package assistant

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/nwverse/persona/server/internal/prompts"
	"github.com/nwverse/persona/server/internal/proto"
)

func enableRouterModeForTest(t *testing.T, s *Service) {
	t.Helper()
	on := true
	s.routerOverride = &on
	oldDelay := routerNoticeDelay
	routerNoticeDelay = 20 * time.Millisecond
	t.Cleanup(func() {
		routerNoticeDelay = oldDelay
		s.routerOverride = nil
	})
}

func TestRouterModeToolsPromptAndSupervisionDisabled(t *testing.T) {
	ctx := context.Background()
	s, _ := newQuietService(t)
	enableRouterModeForTest(t, s)

	// 1. Heavy plan/review/supervision tools are absent, while core dispatch and standalone personal todo tools remain.
	tools := s.Tools(ctx)
	have := map[string]bool{}
	for _, tl := range tools {
		have[tl.Name] = true
	}
	for _, want := range []string{"agents_list", "agent_read", "agent_send", "agent_start", "agent_interrupt", "todo_list", "todo_create", "todo_complete", "inbox_post", "ask_user", "notify_user", "schedule_followup", "schedule_routine"} {
		if !have[want] {
			t.Fatalf("router mode missing essential tool %q", want)
		}
	}
	for _, forbidden := range []string{"task_plan", "task_review", "task_scope", "agent_supervise", "supervision_finish", "concern_report", "direction_name", "leader_progress", "view_show", "list_places", "repositories_list", "inbox_draft", "kb_search", "kb_get"} {
		if have[forbidden] {
			t.Fatalf("router mode exposed excluded tool %q", forbidden)
		}
	}

	// 2. Direct calls to excluded plan/review tools (e.g. from resumed chat memory) are refused cleanly.
	for _, name := range []string{"task_plan", "task_review", "agent_supervise"} {
		res := s.Tool(ctx, ToolCall{MachineID: "server", SessionID: "conv1", Name: name, Arguments: json.RawMessage(`{}`)})
		if !res.IsError || !strings.Contains(res.Content[0].Text, "Router mode") {
			t.Fatalf("Tool(%q) = %+v, want router-mode refusal", name, res)
		}
	}

	// 3. Compact Router prompt (< 5 KB) replaces monolithic CLAUDE.md and omits task_plan/task_review and disabled kb/phone/mail lines.
	md := s.claudeMD(ctx, "server", false)
	if len(md) > 5000 {
		t.Fatalf("router prompt too large: %d bytes", len(md))
	}
	if !strings.Contains(md, "Persona Router") || !strings.Contains(md, "agent_send") || !strings.Contains(md, "定时任务默认静默") {
		t.Fatalf("router prompt missing core identity/dispatch/silent rules: %q", md)
	}
	for _, unwanted := range []string{"task_plan", "task_review", "kb_search", "phone_*", "mail_*"} {
		if strings.Contains(md, unwanted) {
			t.Fatalf("router prompt still mentions %q", unwanted)
		}
	}

	// 4. Supervision policy and background supervisor are disabled.
	p := map[string]any{}
	if err := s.putSupervisionInstructions(ctx, "server", "conv1", p); err != nil {
		t.Fatal(err)
	}
	if got, _ := p["supervision_instructions"].(string); got != "" {
		t.Fatalf("supervision_instructions = %q, want empty in router mode", got)
	}
	if s.backgroundOn(s.settings(ctx)) {
		t.Fatal("backgroundOn = true in router mode, want false")
	}
}

func TestRouterSnapshotStripsTodosPlansAndApprovals(t *testing.T) {
	now := time.Date(2026, 12, 5, 16, 0, 0, 0, time.UTC)
	in := prompts.Snapshot{
		Now:              now,
		Zone:             "UTC",
		Machines:         []prompts.SnapshotMachine{{ID: "mac-local", Name: "Mac", Online: true}},
		Working:          []prompts.SnapshotAgent{{Label: "Desktop Chat", Machine: "Mac", Session: "agy-1"}},
		Tasks:            []prompts.SnapshotTask{{ID: "t1", Title: "Old task"}},
		OpenTodos:        []prompts.SnapshotOpenTodo{{ID: "t1", Title: "Old todo"}},
		OpenTodosTotal:   5,
		OpenTodosLoaded:  true,
		Plans:            []prompts.SnapshotPlan{{ID: "p1", Titles: []string{"Plan A"}, Tasks: 1}},
		PlansTotal:       1,
		Asked:            []prompts.SnapshotAsked{{TodoID: "t1", Question: "Q?"}},
		Unaccepted:       []prompts.SnapshotAccept{{Title: "Verify"}},
		UnacceptedTotal:  1,
		Approvals:        []prompts.SnapshotApproval{{ID: "a1", Title: "Deploy"}},
		FollowingEnabled: true,
		Following:        []prompts.SnapshotFollowing{{Title: "Inbox item"}},
		FollowingTotal:   1,
		Chats:            &prompts.SnapshotChats{AtMe: []prompts.SnapshotChat{{Name: "Team", Unread: 3}}},
		Calendar:         &prompts.SnapshotCalendar{Events: []prompts.SnapshotEvent{{Start: now.Add(time.Hour), End: now.Add(2 * time.Hour), Title: "Standup"}}},
		Followups:        []prompts.SnapshotFollowup{{At: now.Add(time.Hour), Label: "Ping"}},
		FollowupsTotal:   1,
		Routines:         []prompts.SnapshotRoutine{{Label: "Morning", Rule: "0 9 * * *"}},
		RoutinesTotal:    1,
		Missed:           []prompts.SnapshotMiss{{At: now.Add(-time.Hour), Label: "Scan"}},
		MissedTotal:      1,
		KB:               "some kb summary",
	}
	out := routerSnapshot(in)
	if len(out.Machines) != 1 || len(out.Working) != 1 || out.OpenTodosTotal != 5 || !out.OpenTodosLoaded {
		t.Fatalf("routerSnapshot dropped live machines/agents or personal todo count: %+v", out)
	}
	if len(out.OpenTodos) != 0 || len(out.Tasks) != 0 ||
		len(out.Plans) != 0 || out.PlansTotal != 0 || len(out.Asked) != 0 ||
		len(out.Unaccepted) != 0 || out.UnacceptedTotal != 0 || len(out.Approvals) != 0 ||
		out.FollowingEnabled || len(out.Following) != 0 || out.FollowingTotal != 0 ||
		out.Chats != nil || out.Calendar != nil || !out.NoPhone || !out.NoSchedule ||
		out.KB != "" || len(out.Followups) != 0 || out.FollowupsTotal != 0 ||
		len(out.Routines) != 0 || out.RoutinesTotal != 0 || len(out.Missed) != 0 || out.MissedTotal != 0 {
		t.Fatalf("routerSnapshot retained legacy snapshot baggage: %+v", out)
	}
	rendered := prompts.RenderSnapshot(out)
	if !strings.Contains(rendered, "开放待办：共 5 件") {
		t.Fatalf("rendered router snapshot missing open todo count:\n%s", rendered)
	}
	for _, unwanted := range []string{"开放待办索引", "飞书日历", "飞书未读", "iPhone", "已安排的跟进", "每天的定时任务", "没成功的定时任务", "知识库"} {
		if strings.Contains(rendered, unwanted) {
			t.Fatalf("rendered router snapshot still contains %q:\n%s", unwanted, rendered)
		}
	}
}

func TestRouterModeTodayRouteReturnsNilItem(t *testing.T) {
	ctx := context.Background()
	s, _ := newQuietService(t)
	enableRouterModeForTest(t, s)

	req := httptest.NewRequest(http.MethodPost, "/api/v1/assistant/conversations/conv1/today", nil)
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /today status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Item json.RawMessage `json:"item"`
		New  bool            `json:"new"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if string(resp.Item) != "null" || resp.New {
		t.Fatalf("POST /today = %s, want item=null new=false", rec.Body.String())
	}
	items, err := s.feedItems(ctx, "conv1", time.Time{})
	if err != nil {
		t.Fatalf("feedItems: %v", err)
	}
	if len(items) != 0 {
		t.Fatalf("feedItems created %d item(s) in router mode, want 0", len(items))
	}
}

func TestRouterModeAgentSendAutoReportsDesktopCompletionWithoutTodo(t *testing.T) {
	ctx := context.Background()
	s, f := newQuietService(t)
	enableRouterModeForTest(t, s)

	desktop := proto.Session{
		SessionID:    "agy-desktop-1",
		MachineID:    "box",
		Title:        "Top1000 Review",
		Agent:        "antigravity-desktop",
		SourceKind:   proto.SourceRuntime,
		Status:       proto.StatusIdle,
		State:        proto.StateIdle,
		UpdatedAt:    time.Now().Add(-time.Minute),
		Capabilities: &proto.SessionCapabilities{Read: true, Send: true},
	}
	f.setSessions("box", desktop)
	f.items = []proto.Item{
		{Role: "user", Kind: "text", Text: "帮我检查一下报错"},
		{Role: "assistant", Kind: "text", Text: "已经定位并修好，测试全绿。"},
	}

	// Main chat sends directly to Mac Desktop session (even if a legacy `task` arg were passed, no todo is created).
	out, err := s.runTool(ctx, "server", "conv1", "agent_send", json.RawMessage(`{
		"machine":"box",
		"session_id":"agy-desktop-1",
		"text":"帮我检查一下报错",
		"task":{"title":"Should be ignored"}
	}`))
	if err != nil {
		t.Fatalf("agent_send failed: %v", err)
	}
	if !strings.Contains(out, "watching for completion") {
		t.Fatalf("agent_send output = %q, want watching note", out)
	}
	s.todos.mu.RLock()
	todoCount := len(s.todos.todos)
	s.todos.mu.RUnlock()
	if todoCount != 0 {
		t.Fatalf("router mode agent_send created %d todo(s), want 0", todoCount)
	}

	// Desktop session transitions idle -> working -> idle (unread).
	working := desktop
	working.Status = proto.StatusWorking
	working.State = proto.StateWorking
	f.setSessions("box", working)
	s.SessionsChanged(ctx, DeviceSessions{MachineID: "box", Sessions: []proto.Session{working}})

	done := desktop
	done.Status = proto.StatusIdle
	done.State = proto.StateUnread
	done.UpdatedAt = time.Now()
	f.setSessions("box", done)
	s.SessionsChanged(ctx, DeviceSessions{MachineID: "box", Sessions: []proto.Session{done}})

	// Wait for debounced router wake-up notice to arrive in main conversation conv1.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if list := f.notices(); len(list) > 0 {
			got := list[len(list)-1]
			if !strings.Contains(got, "[Agent 进展]") || !strings.Contains(got, "Top1000 Review") || !strings.Contains(got, "已经定位并修好") {
				t.Fatalf("unexpected router wake-up text: %q", got)
			}
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("timed out waiting for router completion wake-up in main conversation")
}

func TestRouterModeAgentSendAutoReportsNeedsYou(t *testing.T) {
	ctx := context.Background()
	s, f := newQuietService(t)
	enableRouterModeForTest(t, s)

	herdr := proto.Session{
		SessionID:    "claude-herdr-1",
		MachineID:    "box",
		Title:        "DevBox Build",
		Agent:        "claude",
		Status:       proto.StatusWorking,
		State:        proto.StateWorking,
		UpdatedAt:    time.Now(),
		Capabilities: &proto.SessionCapabilities{Read: true, Send: true},
	}
	f.setSessions("box", herdr)
	if _, err := s.runTool(ctx, "server", "conv1", "agent_send", json.RawMessage(`{"machine":"box","session_id":"claude-herdr-1","text":"继续跑发布"}`)); err != nil {
		t.Fatalf("agent_send failed: %v", err)
	}

	needs := herdr
	needs.Status = proto.StatusBlocked
	needs.State = proto.StateNeedsYou
	f.setSessions("box", needs)
	s.SessionsChanged(ctx, DeviceSessions{MachineID: "box", Sessions: []proto.Session{needs}})

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if list := f.notices(); len(list) > 0 {
			got := list[len(list)-1]
			if !strings.Contains(got, "[Agent 进展]") || !strings.Contains(got, "正在等待你确认/回复") {
				t.Fatalf("unexpected needs-you wake-up text: %q", got)
			}
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("timed out waiting for router needs-you wake-up in main conversation")
}
