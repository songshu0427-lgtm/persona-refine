package assistant

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/nwverse/persona/server/internal/feishubot"
	"github.com/nwverse/persona/server/internal/i18n"
	"github.com/nwverse/persona/server/internal/proto"
)

// The workbench (#1961, docs/extensions/bots.md "The workbench"): with the bot's `workbench` switch on, the chat gets a
// home card that gathers what Persona has going on and opens every other card (/home), the day at a glance (/today) and
// the Inbox with its actions (/inbox). The home card is the standing board (feishu_board.go) drawn as a home page,
// pinned and kept the only one (feishu_workbench_pin.go). These cards only read the assistant's state and call what
// the app's pages call; nothing here decides anything a model would. With the switch off none of it exists: the
// commands go on as text, no card carries a workbench button and /start has no permission field.

const (
	// wbInboxMost is the most Inbox rows one /inbox card lists: each has a row of buttons.
	wbInboxMost = 6
	// wbHomeRows is how many waiting things, agents at work and Inbox items the home card shows of each.
	wbHomeRows = 3
	// wbFilled is Card 2.0's filled primary button: the one action a card is about.
	wbFilled = "primary_filled"
)

func wbT(l i18n.Lang, key string, args ...i18n.Args) string {
	return i18n.T(l, "assistant-feishu_workbench."+key, args...)
}

// workbenchCommand answers /home, /today and /inbox with the switch on; false when cmd is none of them (or the switch
// is off), so the message goes on as it always did.
func (s *Service) workbenchCommand(ctx context.Context, f FeishuFeatures, cmd string) bool {
	if !f.Workbench {
		return false
	}
	// The cards stand on their own: quoting the one-word command above them only adds a line.
	reply := func(c *feishubot.Card, fallback string) {
		if _, err := s.botPost(ctx, "", c, fallback); err != nil {
			s.logf("bots: workbench: %v", err)
		}
	}
	switch cmd {
	case "/home", "/工作台", "/主页": // i18n-ignore: command aliases typed by the user; the catalogs describe them in /help
		s.summonWorkbench(ctx)
	case "/today", "/今日", "/今天": // i18n-ignore: command aliases typed by the user
		reply(s.todayCard(ctx))
	case "/inbox", "/收件箱": // i18n-ignore: command aliases typed by the user
		reply(s.inboxCard(ctx))
	default:
		return false
	}
	return true
}

// workbenchNav answers a workbench button ({a: nav, to}): a switch of where messages go is a toast; a card is posted
// from a goroutine (Feishu gives the callback 3 seconds).
func (s *Service) workbenchNav(ctx context.Context, a *feishubot.CardAction) *feishubot.CardResponse {
	l := s.botLang(ctx)
	f, _ := s.feishuFeatures(ctx)
	if !f.Workbench {
		return toast("info", i18n.T(l, "assistant-feishu_cards.card_expired"))
	}
	to := a.Str("to")
	switch to {
	case "new", "main":
		if !f.Main {
			return toast("error", i18n.T(l, "assistant-feishu_cards.main_off"))
		}
		if to == "new" {
			s.setBotCurrent(botTarget{Kind: targetPersona})
			return toast("success", i18n.T(l, "assistant-feishu_cards.next_is_new"))
		}
		s.setBotCurrent(botTarget{Kind: targetMain})
		return toast("success", i18n.T(l, "assistant-feishu_cards.now_to_main"))
	case "agents", "start":
		if !f.Agents {
			return toast("error", i18n.T(l, "assistant-feishu_cards.agents_off_short"))
		}
	case "refresh":
		go func() {
			cctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			s.workbenchRefresh(cctx)
		}()
		return toast("success", wbT(l, "refreshed"))
	case "ix":
		id := a.Str("id")
		go func() {
			cctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			s.workbenchBringCard(cctx, id)
		}()
		return toast("info", wbT(l, "opening"))
	case "today", "inbox", "tasks", "home", "list":
	default:
		return toast("info", i18n.T(l, "assistant-feishu_cards.card_expired"))
	}
	go func() {
		cctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		post := func(c *feishubot.Card, fallback string) {
			if _, err := s.botPost(cctx, "", c, fallback); err != nil {
				s.logf("bots: workbench %s: %v", to, err)
			}
		}
		switch to {
		case "agents":
			post(s.agentsCard(cctx, ""))
		case "start":
			post(s.startAgentCard(cctx, ""), "")
		case "list":
			post(s.conversationsCard(cctx))
		case "tasks":
			for _, oc := range s.tasksOverview(cctx) {
				post(oc.card, oc.fallback)
			}
		case "today":
			post(s.todayCard(cctx))
		case "inbox":
			post(s.inboxCard(cctx))
		case "home":
			s.summonWorkbench(cctx)
		}
	}()
	return toast("info", wbT(l, "opening"))
}

func wbNavButton(label, style, to string) feishubot.Button {
	return feishubot.Btn(label, style, map[string]any{"a": "nav", "to": to})
}

// wbCounts is what the home card sums up.
type wbCounts struct {
	working, unread, idle int // agents by state
	pending               int // questions and approvals waiting
	online, machines      int
}

// wbAgent is an agent at work, as the home card lists it.
type wbAgent struct {
	d    Device
	sess proto.Session
}

// wbIdleFor is how recently an idle agent must have moved to count as one of the owner's.
const wbIdleFor = 48 * time.Hour

func (s *Service) workbenchCount(ctx context.Context, now time.Time) (wbCounts, []wbAgent) {
	var c wbCounts
	var busy []wbAgent
	for _, d := range s.devices(ctx) {
		c.machines++
		if d.Online {
			c.online++
		}
		list, _ := s.sessions(ctx, d.ID)
		for _, sess := range list {
			if sess.Assistant {
				continue
			}
			switch sess.State {
			case proto.StateNeedsYou, proto.StateWorking:
				c.working++
				busy = append(busy, wbAgent{d, sess})
			case proto.StateUnread:
				c.unread++
				busy = append(busy, wbAgent{d, sess})
			case proto.StateIdle:
				if now.Sub(sess.UpdatedAt) < wbIdleFor {
					c.idle++
				}
			}
		}
	}
	order := map[string]int{proto.StateNeedsYou: 0, proto.StateWorking: 1, proto.StateUnread: 2}
	slices.SortStableFunc(busy, func(a, b wbAgent) int { return order[a.sess.State] - order[b.sess.State] })
	c.pending = len(s.pendingInteractions())
	return c, busy
}

// homeCard is the workbench: where messages go, what waits for the owner (each with a way to it), the agents at work,
// the Inbox, the next meeting, and a button for every other card and companion bot. said is the card without its
// "updated at" note, to tell a redraw that would change nothing (boardPut).
func (s *Service) homeCard(ctx context.Context, f FeishuFeatures) (card *feishubot.Card, fallback, said string) {
	l, web := s.botLang(ctx), s.webBase(ctx)
	loc := s.location(ctx)
	now := s.standing.clock()
	c, busy := s.workbenchCount(ctx, now)
	title := wbT(l, "home_title")
	card = feishubot.NewCard(title, feishubot.Blue, wbT(l, "home_summary"))
	var fb strings.Builder
	fb.WriteString(title + "\n")
	target := s.targetLabel(ctx, s.botTargetFor("", ""))
	card.Markdown(wbT(l, "home_target", i18n.Args{"target": feishubot.EscapeMarkdown(clip(target, 40))}))

	// What waits for the owner, as the board lists it: a card that holds something up can be brought down here.
	rows := s.boardRows(ctx, l, web, now)
	if len(rows) == 0 {
		card.Markdown("✅ " + wbT(l, "home_nothing_waits"))
	} else {
		card.HR().Markdown("**🔴 " + wbT(l, "home_waits_head", i18n.Args{"count": len(rows)}) + "**")
		for i, r := range rows {
			if i == wbHomeRows {
				card.Note(wbT(l, "home_waits_more", i18n.Args{"count": len(rows) - wbHomeRows}))
				break
			}
			line := "**" + feishubot.EscapeMarkdown(r.from) + "** · " + feishubot.EscapeMarkdown(r.summary)
			if r.blocking {
				card.Markdown(line).Buttons(feishubot.Btn(wbT(l, "btn_answer"), wbFilled, map[string]any{"a": "nav", "to": "ix", "id": r.id}))
			} else {
				card.Markdown(line)
			}
			fmt.Fprintf(&fb, "- %s · %s\n", r.from, r.summary)
		}
	}

	// The agents at work.
	card.HR().Markdown("**🤖 " + wbAgentsLine(l, c) + "**")
	icons := map[string]string{proto.StateNeedsYou: "🔴", proto.StateWorking: "🟢", proto.StateUnread: "🔵"}
	for i, r := range busy {
		if i == wbHomeRows {
			break
		}
		label := clip(oneLine(agentLabel(r.sess)), 24)
		line := icons[r.sess.State] + " **" + feishubot.EscapeMarkdown(label) + "** · " + feishubot.EscapeMarkdown(r.d.Name)
		if r.sess.LastText != "" {
			line += "\n" + feishubot.EscapeMarkdown(clip(oneLine(stripMarkdownMarks(r.sess.LastText)), 70))
		}
		card.Markdown(line).Buttons(feishubot.Btn(i18n.T(l, "assistant-feishu_cards.chat_here"), feishubot.Default,
			map[string]any{"a": "switch", "k": targetAgent, "m": r.d.ID, "s": r.sess.SessionID, "t": label + " · " + r.d.Name}))
	}

	// The day and machines.
	card.HR()
	var day strings.Builder
	day.WriteString("🖥 " + wbT(l, "home_machines", i18n.Args{"online": c.online, "count": c.machines}))
	card.Markdown(day.String())
	fb.WriteString(day.String())

	// Buttons: the other cards, then the companion bots.
	var row1 []feishubot.Button
	if f.Main {
		row1 = append(row1, wbNavButton(wbT(l, "btn_main"), feishubot.Default, "main"), wbNavButton(wbT(l, "btn_new"), feishubot.Default, "new"))
	}
	if f.Agents {
		row1 = append(row1, wbNavButton(wbT(l, "btn_agents"), feishubot.Default, "agents"), wbNavButton(wbT(l, "btn_start"), feishubot.Default, "start"))
	}
	if len(row1) > 0 {
		card.Buttons(row1...)
	}
	companions := s.companionBots(ctx)
	row2 := []feishubot.Button{wbNavButton(wbT(l, "btn_today"), feishubot.Default, "today"), wbNavButton(wbT(l, "btn_tasks"), feishubot.Default, "tasks"), wbNavButton(wbT(l, "btn_refresh"), feishubot.Default, "refresh")}
	card.Buttons(row2...)
	var jump []feishubot.Button
	for _, b := range companions {
		label := strings.TrimSpace(b.Icon + " " + b.Name)
		jump = append(jump, feishubot.LinkBtn(label, b.link()))
	}
	if len(jump) > 0 {
		card.Markdown("**🧭 " + wbT(l, "home_agents_head") + "**").Buttons(jump...)
	}
	said = card.JSON()
	card.Note(wbT(l, "home_note_pinned", i18n.Args{"time": now.In(loc).Format("15:04")}))
	return card, clip(strings.TrimSpace(fb.String()), reportFallbackMax), said
}

// stripMarkdownMarks is a line without its Markdown marks (an agent's last words on one line, not a renderer).
func stripMarkdownMarks(s string) string {
	r := strings.NewReplacer("```", "", "**", "", "`", "", "## ", "", "# ", "", "> ", "")
	return r.Replace(s)
}

// todayCard is the day at a glance: the main conversation's "Today" (the one the app shows), plus what waits.
func (s *Service) todayCard(ctx context.Context) (*feishubot.Card, string) {
	l, loc := s.botLang(ctx), s.location(ctx)
	now := s.standing.clock().In(loc)
	title := wbT(l, "today_title", i18n.Args{"date": now.Format(wbT(l, "date_layout")), "weekday": wbT(l, "weekday_"+now.Weekday().String())})
	card := feishubot.NewCard(title, feishubot.Wathet, title)
	var body todayBody
	if main := s.settings(ctx).Main; main != "" {
		if it, _, err := s.ensureToday(ctx, main); err == nil {
			_ = json.Unmarshal(it.Body, &body)
		}
	}
	c, _ := s.workbenchCount(ctx, now)
	var b strings.Builder
	section := func(head string, lines []string) {
		if len(lines) == 0 {
			return
		}
		fmt.Fprintf(&b, "**%s**\n", head)
		for _, ln := range lines {
			fmt.Fprintf(&b, "- %s\n", ln)
		}
		b.WriteString("\n")
	}
	var wait []string
	if c.pending > 0 {
		wait = append(wait, wbT(l, "today_pending", i18n.Args{"count": c.pending}))
	}
	for _, t := range body.Waiting {
		wait = append(wait, feishubot.EscapeMarkdown(clip(t.Title, 60)))
	}
	section(wbT(l, "today_waiting"), wait)
	var meet []string
	for _, m := range body.Meetings {
		meet = append(meet, m.Start.In(loc).Format("15:04")+"–"+m.End.In(loc).Format("15:04")+" "+feishubot.EscapeMarkdown(clip(m.Title, 40)))
	}
	section(wbT(l, "today_meetings"), meet)
	var done []string
	for _, t := range body.Done {
		done = append(done, feishubot.EscapeMarkdown(clip(t.Title, 60)))
	}
	section(wbT(l, "today_done"), done)
	var fail []string
	for _, x := range body.Failed {
		line := feishubot.EscapeMarkdown(clip(x.Title, 40))
		if x.Why != "" {
			line = wbT(l, "pair", i18n.Args{"a": line, "b": feishubot.EscapeMarkdown(clip(x.Why, 60))})
		}
		fail = append(fail, line)
	}
	section(wbT(l, "today_failed"), fail)
	var at []string
	for _, ch := range body.AtMe {
		at = append(at, feishubot.EscapeMarkdown(clip(ch.Name, 20))+" · "+feishubot.EscapeMarkdown(clip(ch.Preview, 40)))
	}
	section(wbT(l, "today_at_me"), at)
	quiet := strings.TrimSpace(b.String()) == ""
	fmt.Fprintf(&b, "**%s**\n", wbT(l, "today_now"))
	fmt.Fprintf(&b, "🤖 %s\n", wbAgentsLine(l, c))
	if body.Working > 0 {
		fmt.Fprintf(&b, "%s\n", wbT(l, "today_working", i18n.Args{"count": body.Working}))
	}
	if quiet {
		b.WriteString("\n" + wbT(l, "today_quiet"))
	}
	card.Markdown(strings.TrimSpace(b.String()))
	card.Buttons(wbNavButton(wbT(l, "btn_tasks"), feishubot.Default, "tasks"),
		wbNavButton(wbT(l, "btn_home"), feishubot.Default, "home"))
	return card, title + "\n\n" + strings.TrimSpace(b.String())
}

func (s *Service) inboxCard(ctx context.Context) (*feishubot.Card, string) {
	return s.homeCardNoSaid(ctx)
}

func (s *Service) homeCardNoSaid(ctx context.Context) (*feishubot.Card, string) {
	f, _ := s.feishuFeatures(ctx)
	card, fb, _ := s.homeCard(ctx, f)
	return card, fb
}

func (s *Service) workbenchInboxAction(ctx context.Context, _ *feishubot.CardAction) *feishubot.CardResponse {
	return toast("info", i18n.T(s.botLang(ctx), "assistant-feishu_cards.card_expired"))
}

// wbModeSelect is the /start form's permission field: one of proto.PermissionModes, or none (the launcher's own).
func wbModeSelect(l i18n.Lang) map[string]any {
	opts := make([]feishubot.Option, 0, len(proto.PermissionModes))
	for _, m := range proto.PermissionModes {
		opts = append(opts, feishubot.Option{Label: wbT(l, "mode_"+m), Value: m})
	}
	return feishubot.Select("mode", wbT(l, "mode_placeholder"), opts, false)
}

// wbClock is when, as a time that stays true on a card nobody redraws: the clock today, the date before.
func wbClock(loc *time.Location, t, now time.Time) string {
	if t.IsZero() {
		return ""
	}
	t, now = t.In(loc), now.In(loc)
	if t.YearDay() == now.YearDay() && t.Year() == now.Year() {
		return t.Format("15:04")
	}
	return t.Format("01-02 15:04")
}

// wbAgentsLine says what the agents do, leaving out the states nobody is in.
func wbAgentsLine(l i18n.Lang, c wbCounts) string {
	var parts []string
	for _, p := range []struct {
		n   int
		key string
	}{{c.working, "agents_working"}, {c.unread, "agents_unread"}, {c.idle, "agents_idle"}} {
		if p.n > 0 {
			parts = append(parts, wbT(l, p.key, i18n.Args{"count": p.n}))
		}
	}
	if len(parts) == 0 {
		return wbT(l, "agents_none")
	}
	return wbT(l, "agents_head") + strings.Join(parts, " · ")
}
