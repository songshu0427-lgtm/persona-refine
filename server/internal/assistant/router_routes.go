package assistant

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/nwverse/persona/server/internal/apierr"
	"github.com/nwverse/persona/server/internal/prompts"
	"github.com/nwverse/persona/server/internal/proto"
	"github.com/nwverse/persona/server/internal/rpc"
)

// RouterWatchLiveView extends RouterWatchView with live independent-agent status for the Notebook UI.
type RouterWatchLiveView struct {
	RouterWatchView
	Status   string `json:"status,omitempty"`
	State    string `json:"state,omitempty"`
	Activity string `json:"activity,omitempty"`
	Title    string `json:"title,omitempty"`
	Agent    string `json:"agent,omitempty"`
	Online   bool   `json:"online,omitempty"`
}

func (s *Service) liveSessionForWatch(ctx context.Context, machineID, sessionID string) (proto.Session, bool) {
	if list, _, ok, err := s.localSessions(machineID); ok && err == nil {
		for _, c := range list {
			if c.SessionID == sessionID {
				return c, true
			}
		}
	}
	return s.session(ctx, machineID, sessionID)
}

func (s *Service) enrichRouterWatches(ctx context.Context, list []RouterWatchView) []RouterWatchLiveView {
	out := make([]RouterWatchLiveView, 0, len(list))
	for _, w := range list {
		item := RouterWatchLiveView{RouterWatchView: w}
		if c, ok := s.liveSessionForWatch(ctx, w.MachineID, w.SessionID); ok {
			item.Status = string(c.Status)
			item.State = string(c.State)
			item.Activity = c.Activity
			item.Title = c.Title
			item.Agent = c.Agent
			item.Online = c.Status != proto.StatusOffline
			if item.Label == "" || item.Label == short(w.SessionID) {
				item.Label = routerAgentLabel(c, c.Cwd)
			}
		}
		out = append(out, item)
	}
	return out
}

// snapshotWatchedAgents returns the independent Agents currently watched by conversation `self`,
// rendered at the top of `<persona-context>` in Router mode so each conversation keeps its own focus cleanly.
func (s *Service) snapshotWatchedAgents(ctx context.Context, self string) []prompts.SnapshotWatchedAgent {
	if !s.routerMode() || strings.TrimSpace(self) == "" {
		return nil
	}
	watches := s.routerWatchesView(ctx, self)
	if len(watches) == 0 {
		return nil
	}
	now := time.Now()
	out := make([]prompts.SnapshotWatchedAgent, 0, len(watches))
	for _, w := range watches {
		status := "watching"
		label := w.Label
		if c, ok := s.liveSessionForWatch(ctx, w.MachineID, w.SessionID); ok {
			if c.Title != "" {
				label = c.Title
			}
			switch {
			case c.State == proto.StateNeedsYou || c.Status == proto.StatusBlocked:
				status = "待确认"
			case c.Status == proto.StatusWorking || c.Starting:
				status = "工作中"
			case c.TurnError != "" || c.Status == proto.StatusInterrupted:
				status = "异常"
			case c.Status == proto.StatusOffline:
				status = "已停止"
			default:
				status = "空闲/完成"
			}
		}
		elapsedMin := 0
		if !w.DispatchedAt.IsZero() && now.After(w.DispatchedAt) {
			elapsedMin = int(now.Sub(w.DispatchedAt) / time.Minute)
		}
		out = append(out, prompts.SnapshotWatchedAgent{
			Machine:    cmp.Or(w.MachineName, w.MachineID),
			MachineID:  w.MachineID,
			Session:    w.SessionID,
			Label:      cmp.Or(label, short(w.SessionID)),
			Status:     status,
			Note:       w.Note,
			Stalled:    w.StallStage > 0,
			ElapsedMin: elapsedMin,
		})
	}
	return out
}

func (s *Service) routerRoutes() {
	s.handle("GET /api/v1/assistant/router/watches", func(w http.ResponseWriter, r *http.Request) {
		conv := strings.TrimSpace(r.URL.Query().Get("conversation"))
		list := s.routerWatchesView(r.Context(), conv)
		apierr.WriteJSON(w, map[string]any{
			"router_mode": s.routerMode(),
			"watches":     s.enrichRouterWatches(r.Context(), list),
		})
	})

	s.handle("POST /api/v1/assistant/router/watches", func(w http.ResponseWriter, r *http.Request) {
		if !fullRole(r) {
			apierr.Write(w, http.StatusForbidden, errors.New("read-only device"))
			return
		}
		if !s.routerMode() {
			apierr.Write(w, http.StatusBadRequest, errors.New("router mode is not enabled"))
			return
		}
		var in struct {
			ConversationID string `json:"conversation_id"`
			MachineID      string `json:"machine_id"`
			SessionID      string `json:"session_id"`
			Note           string `json:"note"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&in); err != nil {
			apierr.Write(w, http.StatusBadRequest, err)
			return
		}
		am, c, err := s.findAgent(r.Context(), in.MachineID, in.SessionID)
		if err != nil {
			apierr.Write(w, http.StatusNotFound, err)
			return
		}
		if c.Assistant {
			apierr.Write(w, http.StatusBadRequest, errors.New("cannot watch an assistant conversation"))
			return
		}
		target := strings.TrimSpace(in.ConversationID)
		if target == "" {
			target = s.settings(r.Context()).Main
		}
		if target == "" {
			apierr.Write(w, http.StatusBadRequest, errors.New("conversation_id is required"))
			return
		}
		working := c.Status == proto.StatusWorking || c.Starting
		label := routerAgentLabel(c, c.Cwd)
		s.routerWatchAgentWithNote(r.Context(), target, am.ID, am.Name, c.SessionID, label, in.Note, c.UpdatedAt, working)
		s.publish(r.Context())
		apierr.WriteJSON(w, map[string]any{
			"ok":      true,
			"watches": s.enrichRouterWatches(r.Context(), s.routerWatchesView(r.Context(), target)),
		})
	})

	s.handle("DELETE /api/v1/assistant/router/watches/{mid}/{sid}", func(w http.ResponseWriter, r *http.Request) {
		if !fullRole(r) {
			apierr.Write(w, http.StatusForbidden, errors.New("read-only device"))
			return
		}
		mid := strings.TrimSpace(r.PathValue("mid"))
		sid := strings.TrimSpace(r.PathValue("sid"))
		conv := strings.TrimSpace(r.URL.Query().Get("conversation"))
		if sid == "" {
			apierr.Write(w, http.StatusBadRequest, errors.New("session_id is required"))
			return
		}
		removed := s.routerUnwatchAgent(r.Context(), conv, mid, sid)
		if removed {
			s.publish(r.Context())
		}
		apierr.WriteJSON(w, map[string]any{
			"ok":      true,
			"removed": removed,
		})
	})

	// Collie-style seamless handover for ANY Super Agent conversation (main chat OR any topic conversation).
	// Migrates active router watches + tasks/*.md conversation ownership to a fresh conversation with zero
	// interruption to independent Agents.
	s.handle("POST /api/v1/assistant/conversations/{id}/handover", func(w http.ResponseWriter, r *http.Request) {
		if !fullRole(r) {
			apierr.Write(w, http.StatusForbidden, errors.New("read-only device"))
			return
		}
		oldID := strings.TrimSpace(r.PathValue("id"))
		if oldID == "" {
			apierr.Write(w, http.StatusBadRequest, errors.New("conversation id is required"))
			return
		}
		var in struct {
			Carry string `json:"carry"` // summary (default) | none
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&in); err != nil && !errors.Is(err, io.EOF) {
			apierr.Write(w, http.StatusBadRequest, err)
			return
		}
		if in.Carry != "" && in.Carry != "summary" && in.Carry != "none" {
			apierr.Write(w, http.StatusBadRequest, fmt.Errorf("carry %q: summary or none", in.Carry))
			return
		}
		res, err := s.handoverConversation(r.Context(), oldID, in.Carry != "none")
		if err != nil {
			apierr.Call(w, err)
			return
		}
		apierr.WriteJSON(w, res)
	})
}

type conversationHandoverResult struct {
	OK           bool          `json:"ok"`
	FromID       string        `json:"from_id"`
	ToID         string        `json:"to_id"`
	MachineID    string        `json:"machine_id"`
	IsMain       bool          `json:"is_main"`
	WatchesMoved int           `json:"watches_moved"`
	TasksMoved   int           `json:"tasks_moved"`
	Session      proto.Session `json:"session"`
}

func (s *Service) handoverConversation(ctx context.Context, oldID string, carry bool) (conversationHandoverResult, error) {
	cfg := s.settings(ctx)
	isMain := oldID == cfg.Main
	preferredMachine := cfg.MachineID
	if isMain {
		preferredMachine = cfg.mainRouteMachine()
	}
	machine, oldSess, found := s.findSession(ctx, oldID, preferredMachine)
	if !found {
		return conversationHandoverResult{}, fmt.Errorf("conversation %s not found", short(oldID))
	}
	if !oldSess.Assistant {
		return conversationHandoverResult{}, badRequest(errors.New("handover is only available for Persona assistant conversations"))
	}
	if oldSess.Status == proto.StatusWorking || oldSess.Starting ||
		(oldSess.Compaction != nil && oldSess.Compaction.State == proto.CompactionRunning) {
		return conversationHandoverResult{}, &rpc.Error{Code: "busy", Message: "当前对话还在回复或压缩中，请等这一轮结束后再换班"}
	}

	oldTitle := strings.TrimSpace(oldSess.Title)
	if oldTitle == "" && isMain {
		oldTitle = mainTitle
	}
	watches := s.routerWatchesView(ctx, oldID)

	// Capture recent summary/turns via node assistant.handoff (fallback to agent_read).
	var handoff mainHandoff
	if carry {
		cctx, cancel := context.WithTimeout(ctx, 25*time.Second)
		err := s.call(cctx, machine, DeviceAssistantHandoff, map[string]any{"session_id": oldID}, &handoff)
		cancel()
		if err != nil || (handoff.Summary == "" && len(handoff.Recent) == 0) {
			rctx, rcancel := context.WithTimeout(ctx, 12*time.Second)
			if txt, rerr := s.toolAgentRead(rctx, machine, oldID, 4); rerr == nil && strings.TrimSpace(txt) != "" {
				handoff.Summary = clipRouterExcerpt(strings.TrimSpace(txt), 2400)
			}
			rcancel()
		}
	}

	// Preserve the old conversation's launcher/model/effort pick.
	var pickLauncher, pickModel, pickEffort, pickPerm string
	if p, ok := s.modelPickOf(ctx, machine, oldID); ok {
		pickLauncher, pickModel, pickEffort = p.Launcher, p.Model, p.Effort
	} else {
		pickLauncher, pickModel, pickEffort = oldSess.Launcher, oldSess.Model, oldSess.Effort
	}
	pickPerm = oldSess.PermissionMode

	promptText := buildHandoverOpeningPrompt(oldID, oldTitle, isMain, watches, handoff, carry)

	if isMain {
		// Put away the current main conversation cleanly without losing watches.
		if _, _, err := s.newMain(ctx, false, oldID); err != nil {
			return conversationHandoverResult{}, err
		}
	}

	startReq := StartParams{
		MachineID:      machine,
		Text:           promptText,
		Launcher:       pickLauncher,
		Model:          pickModel,
		Effort:         pickEffort,
		PermissionMode: pickPerm,
		Main:           isMain,
		Origin:         OriginUser,
	}
	newSess, err := s.start(ctx, startReq)
	if err != nil {
		return conversationHandoverResult{}, err
	}

	// Preserve model pick on the new conversation when explicitly picked.
	if pickLauncher != "" || pickModel != "" || pickEffort != "" {
		s.keepStartPick(ctx, &newSess, pickLauncher, pickModel, pickEffort, isMain)
	}

	// Migrate watches and tasks/*.md ownership from oldID -> newSess.SessionID.
	watchesMoved := s.handOverRouterWatches(ctx, oldID, newSess.SessionID)
	tasksMoved := s.migrateTaskMarkdownOwner(ctx, machine, oldID, newSess.SessionID)

	if !isMain {
		if oldTitle != "" && oldTitle != "Claude Code" {
			_ = s.renameConversation(ctx, newSess, oldTitle, titleByUser)
			newSess.Title = oldTitle
			archivedTitle := oldTitle
			if !strings.HasSuffix(archivedTitle, "（已换班）") {
				archivedTitle += "（已换班）"
			}
			_ = s.renameConversation(ctx, oldSess, archivedTitle, titleByAssistant)
		}
		_, _ = s.setArchived(ctx, machine, oldID, true, titleByAssistant)
	}

	s.publish(ctx)
	return conversationHandoverResult{
		OK:           true,
		FromID:       oldID,
		ToID:         newSess.SessionID,
		MachineID:    newSess.MachineID,
		IsMain:       isMain,
		WatchesMoved: watchesMoved,
		TasksMoved:   tasksMoved,
		Session:      newSess,
	}, nil
}

func buildHandoverOpeningPrompt(oldID, oldTitle string, isMain bool, watches []RouterWatchView, h mainHandoff, carry bool) string {
	var b strings.Builder
	kind := "专题对话"
	if isMain {
		kind = "主对话"
	}
	fmt.Fprintf(&b, "[上下文换班] 你正在无缝接班上一个%s「%s」（旧会话 ID: `%s`）。请承接它的上下文继续为我服务，不要重复派发已经在跑的独立 Agent。\n", kind, cmp.Or(oldTitle, short(oldID)), oldID)

	if len(watches) > 0 {
		fmt.Fprintf(&b, "\n### 已自动接管的正在监听独立 Agent（共 %d 个）\n", len(watches))
		for _, w := range watches {
			fmt.Fprintf(&b, "- %s（%s，`%s/%s`）", cmp.Or(w.Label, short(w.SessionID)), cmp.Or(w.MachineName, w.MachineID), w.MachineID, w.SessionID)
			if w.Note != "" {
				fmt.Fprintf(&b, " — %s", w.Note)
			}
			b.WriteByte('\n')
		}
	}

	if carry {
		if strings.TrimSpace(h.Summary) != "" {
			b.WriteString("\n### 上一段对话交接摘要\n")
			b.WriteString(strings.TrimSpace(h.Summary))
			b.WriteByte('\n')
		}
		if len(h.Recent) > 0 {
			b.WriteString("\n### 上一段最近几轮要点\n")
			for _, turn := range h.Recent {
				role := "用户"
				if strings.EqualFold(turn.Role, "assistant") {
					role = "助手"
				}
				fmt.Fprintf(&b, "- %s：%s\n", role, clipRouterInline(turn.Text, 240))
			}
		}
	}

	b.WriteString("\n请先快速扫一眼本对话名下的 `tasks/*.md`（如有关联任务），然后用 **≤ 3 行** 简明确认已接班及当前正在盯的线即可（无需向任何独立 Agent 发消息）。")
	return b.String()
}

// migrateTaskMarkdownOwner rewrites `对话: <oldID>` lines in `<assistantDir>/tasks/*.md` to `<newID>`
// when the assistant workspace is accessible locally on this manager host.
func (s *Service) migrateTaskMarkdownOwner(ctx context.Context, machine, oldID, newID string) int {
	if oldID == "" || newID == "" || oldID == newID {
		return 0
	}
	d, ok := s.device(ctx, machine)
	if !ok {
		return 0
	}
	dir := filepath.Join(s.spaceCwd(d, ""), "tasks")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	moved := 0
	for _, ent := range entries {
		if ent.IsDir() || !strings.HasSuffix(strings.ToLower(ent.Name()), ".md") {
			continue
		}
		p := filepath.Join(dir, ent.Name())
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		text := string(raw)
		if !strings.Contains(text, oldID) {
			continue
		}
		lines := strings.Split(text, "\n")
		changed := false
		for i, line := range lines {
			lower := strings.ToLower(line)
			if (strings.Contains(line, "对话") || strings.Contains(lower, "conversation")) && strings.Contains(line, oldID) {
				lines[i] = strings.ReplaceAll(line, oldID, newID)
				changed = true
			}
		}
		if !changed {
			continue
		}
		if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")), 0o600); err == nil {
			moved++
		}
	}
	return moved
}
