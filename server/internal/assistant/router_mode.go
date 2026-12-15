package assistant

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/nwverse/persona/server/internal/prompts"
	"github.com/nwverse/persona/server/internal/proto"
)

// routerNoticeTool marks a lightweight Router-mode completion/attention trigger delivered back into the
// dispatching assistant conversation (Collie-style auto-report without todos, plan cards, or review state machines).
const routerNoticeTool = "router_notice"

// routerWatchesSettingKey persists active per-conversation agent watches across manager restarts.
const routerWatchesSettingKey = "assistant.router_watches.v1"

// routerNoticeDelay debounces brief idle blips between tool calls before waking the router conversation.
var routerNoticeDelay = 3 * time.Second

// routerBatchWindow coalesces multiple agent completions/alerts targeting the same conversation into one turn.
var routerBatchWindow = 1500 * time.Millisecond

// routerWatchTTL bounds how long a single agent dispatch watch stays active without completing.
var routerWatchTTL = 12 * time.Hour

// routerStallSchedule defines exponential backoff intervals for non-intrusive stall reminders while a watched
// agent remains "working" with no observed status/transcript/activity movement.
var routerStallSchedule = []time.Duration{15 * time.Minute, 30 * time.Minute, 60 * time.Minute}

// routerExcludedTools are the heavy plan-card, task-review, direction, and supervision tools hidden in Router mode.
// Personal todo tools (todo_list/get/create/update/complete/reopen/delete) intentionally remain available for
// standalone human todos (e.g., Feishu scanning), strictly decoupled from agent_send/agent_start execution.
var routerExcludedTools = map[string]bool{
	"supervision_finish":        true,
	"agent_supervise":           true,
	"ask_escalate":              true,
	"task_plan":                 true,
	"task_plan_withdraw":        true,
	"task_review":               true,
	"task_scope":                true,
	"task_decided":              true,
	"task_start_screen":         true,
	"task_start_keys":           true,
	"task_retry":                true,
	"todo_repositories_get":     true,
	"todo_repositories_set":     true,
	"todo_repository_links_set": true,
	"todo_repository_links_add": true,
	"concern_report":            true,
	"direction_name":            true,
	"leader_progress":           true,
	"view_show":                 true,
	"view_update":               true,
	"view_get":                  true,
	"list_places":               true,
	"save_place":                true,
	"repositories_list":         true,
	"repository_get":            true,
	"repository_add":            true,
	"inbox_suggest":             true,
	"inbox_draft":               true,
	"inbox_folders":             true,
	"inbox_move":                true,
}

func isKBTool(name string) bool {
	return strings.HasPrefix(name, "kb_")
}

// routerExtraTools exposes non-intrusive watch/unwatch tools in Router mode (Collie-style subscribe/unsubscribe
// without modifying or sending messages to independent Agents).
func routerExtraTools() []proto.Tool {
	return []proto.Tool{
		{
			Name: "agent_watch",
			Description: "Non-intrusively subscribe this conversation to an existing independent Agent (started manually in the Agents tab or elsewhere). " +
				"Does NOT send any message or modify the Agent; when the Agent finishes, needs user confirmation, errors, or stalls, this conversation receives an automatic [Agent 进展] update.",
			InputSchema: json.RawMessage(`{
				"type": "object",
				"properties": {
					"machine": {"type": "string", "description": "Optional machine id or display name (helps disambiguate short session ids)."},
					"session_id": {"type": "string", "description": "Full or unique prefix session_id of the independent Agent to watch."},
					"note": {"type": "string", "description": "Optional short note describing what this conversation is watching for."}
				},
				"required": ["session_id"]
			}`),
		},
		{
			Name:        "agent_unwatch",
			Description: "Stop watching an independent Agent for this conversation without affecting the Agent itself.",
			InputSchema: json.RawMessage(`{
				"type": "object",
				"properties": {
					"machine": {"type": "string", "description": "Optional machine id or display name."},
					"session_id": {"type": "string", "description": "Full or unique prefix session_id of the watched Agent."}
				},
				"required": ["session_id"]
			}`),
		},
	}
}

type routerWatch struct {
	TargetConv       string    `json:"target_conv"`
	MachineID        string    `json:"machine_id"`
	MachineName      string    `json:"machine_name,omitempty"`
	SessionID        string    `json:"session_id"`
	Label            string    `json:"label,omitempty"`
	Note             string    `json:"note,omitempty"`
	DispatchedAt     time.Time `json:"dispatched_at"`
	InitialUpdatedAt time.Time `json:"initial_updated_at,omitempty"`
	LastProgressAt   time.Time `json:"last_progress_at,omitempty"`
	LastObservedAct  string    `json:"last_observed_act,omitempty"`
	SawWorking       bool      `json:"saw_working,omitempty"`
	StallStage       int       `json:"stall_stage,omitempty"`
	StalledAt        time.Time `json:"stalled_at,omitempty"`
	pendingState     string
	pendingTimer     *time.Timer
}

// RouterWatchView is the wire/UI representation of an active non-intrusive watch owned by a Super Agent conversation.
type RouterWatchView struct {
	ConversationID string     `json:"conversation_id"`
	MachineID      string     `json:"machine_id"`
	MachineName    string     `json:"machine_name,omitempty"`
	SessionID      string     `json:"session_id"`
	Label          string     `json:"label,omitempty"`
	Note           string     `json:"note,omitempty"`
	DispatchedAt   time.Time  `json:"dispatched_at"`
	LastProgressAt time.Time  `json:"last_progress_at,omitempty"`
	SawWorking     bool       `json:"saw_working,omitempty"`
	StallStage     int        `json:"stall_stage,omitempty"`
	StalledAt      *time.Time `json:"stalled_at,omitempty"`
}

type routerPendingEvent struct {
	Watch      routerWatch
	State      string
	StallDur   time.Duration
	ObservedAt time.Time
}

type routerBatch struct {
	events []*routerPendingEvent
	timer  *time.Timer
}

type routerBook struct {
	mu      sync.Mutex
	saveMu  sync.Mutex
	loaded  bool
	watches map[string]*routerWatch  // keyed by targetConv + "\x00" + canonicalMachine + "\x00" + sessionID
	batches map[string]*routerBatch  // keyed by targetConv for coalescing multiple agent updates into one turn
}

// routerMode reports whether lightweight Collie-style Router mode is active (no todos, plan cards, or task review;
// direct non-intrusive agent_send/agent_start/agent_watch with persistent per-conversation auto-report callbacks).
func (s *Service) routerMode() bool {
	if s.routerOverride != nil {
		return *s.routerOverride
	}
	v := strings.TrimSpace(strings.ToLower(os.Getenv("PERSONA_ROUTER_MODE")))
	return v == "1" || v == "true" || v == "yes" || v == "on"
}

func routerFilterTools(tools []proto.Tool, kbOn bool) []proto.Tool {
	out := make([]proto.Tool, 0, len(tools))
	for _, t := range tools {
		if routerExcludedTools[t.Name] {
			continue
		}
		if !kbOn && isKBTool(t.Name) {
			continue
		}
		out = append(out, t)
	}
	return out
}

// routerSnapshot strips agent-task, plan-card, task-review, approval, inbox-following, calendar, connector chat,
// iPhone, KB, routine/followup, and full open-todo index noise from the live snapshot while keeping OpenTodosTotal
// count (fetch details via todo_list on demand), machines, and live agents.
func routerSnapshot(snap prompts.Snapshot) prompts.Snapshot {
	snap.Tasks = nil
	snap.OpenTodos = nil
	snap.Plans, snap.PlansTotal = nil, 0
	snap.Asked = nil
	snap.Unaccepted, snap.UnacceptedTotal = nil, 0
	snap.Approvals = nil
	snap.FollowingEnabled, snap.Following, snap.FollowingTotal = false, nil, 0
	snap.Chats = nil
	snap.Calendar = nil
	snap.NoPhone = true
	snap.NoSchedule = true
	snap.KB = ""
	snap.Followups, snap.FollowupsTotal = nil, 0
	snap.Routines, snap.RoutinesTotal = nil, 0
	snap.Missed, snap.MissedTotal = nil, 0
	return snap
}

func routerAgentLabel(c proto.Session, fallbackCwd string) string {
	if c.Title != "" {
		return c.Title
	}
	if lbl := agentLabel(c); lbl != "" {
		return lbl
	}
	if fallbackCwd != "" {
		return filepath.Base(fallbackCwd)
	}
	return short(c.SessionID)
}

func (s *Service) routerWatchKey(targetConv, machineID, sessionID string) string {
	if s.devs != nil {
		machineID = s.devs.Canonical(machineID)
	}
	return targetConv + "\x00" + machineID + "\x00" + sessionID
}

// ensureRouterWatchesLoadedLocked hydrates persisted watches once from settings; caller holds s.router.mu.
func (s *Service) ensureRouterWatchesLoadedLocked(ctx context.Context) {
	b := &s.router
	if b.loaded {
		return
	}
	if b.watches == nil {
		b.watches = map[string]*routerWatch{}
	}
	st := s.store()
	if st == nil {
		b.loaded = true
		return
	}
	var saved []*routerWatch
	ok, err := st.Setting(ctx, routerWatchesSettingKey, &saved)
	if err != nil {
		s.logf("router watches load: %v", err)
		return
	}
	b.loaded = true
	if !ok || len(saved) == 0 {
		return
	}
	now := time.Now()
	for _, w := range saved {
		if w == nil || w.TargetConv == "" || w.SessionID == "" {
			continue
		}
		if !w.DispatchedAt.IsZero() && now.Sub(w.DispatchedAt) > routerWatchTTL {
			continue
		}
		canonical := w.MachineID
		if s.devs != nil && canonical != "" {
			canonical = s.devs.Canonical(canonical)
		}
		w.MachineID = canonical
		if w.LastProgressAt.IsZero() {
			w.LastProgressAt = cmp.Or(w.DispatchedAt, now)
		}
		key := w.TargetConv + "\x00" + w.MachineID + "\x00" + w.SessionID
		if _, exists := b.watches[key]; !exists {
			b.watches[key] = w
		}
	}
}

// snapshotWatchesForSaveLocked returns a detached slice suitable for persisting outside b.mu.
func (s *Service) snapshotWatchesForSaveLocked() []*routerWatch {
	b := &s.router
	out := make([]*routerWatch, 0, len(b.watches))
	for _, w := range b.watches {
		if w == nil {
			continue
		}
		cp := *w
		cp.pendingTimer = nil
		cp.pendingState = ""
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].TargetConv != out[j].TargetConv {
			return out[i].TargetConv < out[j].TargetConv
		}
		if out[i].MachineID != out[j].MachineID {
			return out[i].MachineID < out[j].MachineID
		}
		return out[i].SessionID < out[j].SessionID
	})
	return out
}

func (s *Service) persistRouterWatches(ctx context.Context, list []*routerWatch) {
	st := s.store()
	if st == nil {
		return
	}
	s.router.saveMu.Lock()
	defer s.router.saveMu.Unlock()
	if ctx == nil || ctx.Err() != nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
	}
	if err := st.PutSetting(ctx, routerWatchesSettingKey, list); err != nil {
		s.logf("router watches save: %v", err)
	}
}

func (s *Service) broadcastRouterWatches(ctx context.Context) {
	if ctx == nil || ctx.Err() != nil {
		ctx = s.runCtx()
	}
	s.event(ctx, map[string]any{"type": "assistant_router_watches"})
}

func (s *Service) routerWatchAgent(ctx context.Context, self, machineID, machineName, sessionID, label string, initialUpdatedAt time.Time, initiallyWorking bool) {
	s.routerWatchAgentWithNote(ctx, self, machineID, machineName, sessionID, label, "", initialUpdatedAt, initiallyWorking)
}

// routerWatchAgentWithNote registers or refreshes a persistent non-intrusive watch owned by conversation `self`.
// Multiple conversations may independently watch their own (or even overlapping) Agents without clobbering each other.
func (s *Service) routerWatchAgentWithNote(ctx context.Context, self, machineID, machineName, sessionID, label, note string, initialUpdatedAt time.Time, initiallyWorking bool) {
	if !s.routerMode() || sessionID == "" {
		return
	}
	target := strings.TrimSpace(self)
	if target == "" {
		target = s.settings(ctx).Main
	}
	if target == "" {
		return
	}
	canonical := machineID
	if s.devs != nil {
		canonical = s.devs.Canonical(machineID)
	}
	key := target + "\x00" + canonical + "\x00" + sessionID
	now := time.Now().UTC()
	b := &s.router
	b.mu.Lock()
	s.ensureRouterWatchesLoadedLocked(ctx)
	if old := b.watches[key]; old != nil && old.pendingTimer != nil {
		old.pendingTimer.Stop()
	}
	b.watches[key] = &routerWatch{
		TargetConv:       target,
		MachineID:        canonical,
		MachineName:      cmp.Or(machineName, canonical),
		SessionID:        sessionID,
		Label:            cmp.Or(label, short(sessionID)),
		Note:             strings.TrimSpace(note),
		DispatchedAt:     now,
		InitialUpdatedAt: initialUpdatedAt,
		LastProgressAt:   now,
		SawWorking:       initiallyWorking,
	}
	snap := s.snapshotWatchesForSaveLocked()
	b.mu.Unlock()
	s.persistRouterWatches(ctx, snap)
	s.broadcastRouterWatches(ctx)
}

// routerUnwatchAgent removes a watch owned by targetConv (or any conversation when targetConv == "").
func (s *Service) routerUnwatchAgent(ctx context.Context, targetConv, machineID, sessionID string) bool {
	canonical := machineID
	if s.devs != nil && canonical != "" {
		canonical = s.devs.Canonical(canonical)
	}
	b := &s.router
	b.mu.Lock()
	s.ensureRouterWatchesLoadedLocked(ctx)
	removed := false
	for key, w := range b.watches {
		if targetConv != "" && w.TargetConv != targetConv {
			continue
		}
		if canonical != "" && w.MachineID != canonical {
			continue
		}
		if w.SessionID != sessionID && !strings.HasPrefix(w.SessionID, sessionID) {
			continue
		}
		if w.pendingTimer != nil {
			w.pendingTimer.Stop()
		}
		delete(b.watches, key)
		removed = true
	}
	var snap []*routerWatch
	if removed {
		snap = s.snapshotWatchesForSaveLocked()
	}
	b.mu.Unlock()
	if removed {
		s.persistRouterWatches(ctx, snap)
		s.broadcastRouterWatches(ctx)
	}
	return removed
}

// handOverRouterWatches transfers all active agent watches from conversation `from` to conversation `to`
// (used when replacing main chat or handing over any long-running Super Agent conversation).
func (s *Service) handOverRouterWatches(ctx context.Context, from, to string) int {
	from = strings.TrimSpace(from)
	to = strings.TrimSpace(to)
	if from == "" || to == "" || from == to {
		return 0
	}
	b := &s.router
	b.mu.Lock()
	s.ensureRouterWatchesLoadedLocked(ctx)
	moved := 0
	toMove := make([]*routerWatch, 0)
	for key, w := range b.watches {
		if w.TargetConv != from {
			continue
		}
		if w.pendingTimer != nil {
			w.pendingTimer.Stop()
			w.pendingTimer = nil
			w.pendingState = ""
		}
		delete(b.watches, key)
		w.TargetConv = to
		toMove = append(toMove, w)
		moved++
	}
	for _, w := range toMove {
		newKey := w.TargetConv + "\x00" + w.MachineID + "\x00" + w.SessionID
		b.watches[newKey] = w
	}
	// Also transfer any buffered batch events targeting `from`.
	if b.batches != nil {
		if oldBatch := b.batches[from]; oldBatch != nil {
			if oldBatch.timer != nil {
				oldBatch.timer.Stop()
			}
			delete(b.batches, from)
			for _, ev := range oldBatch.events {
				ev.Watch.TargetConv = to
				s.enqueueRouterBatchLocked(to, ev)
			}
		}
	}
	var snap []*routerWatch
	if moved > 0 {
		snap = s.snapshotWatchesForSaveLocked()
	}
	b.mu.Unlock()
	if moved > 0 {
		s.persistRouterWatches(ctx, snap)
		s.broadcastRouterWatches(ctx)
		s.logf("router: handed over %d watched agent(s) from %s to %s", moved, short(from), short(to))
	}
	return moved
}

// routerWatchesView returns active watches for conversation `conv` (or all conversations when conv == "").
func (s *Service) routerWatchesView(ctx context.Context, conv string) []RouterWatchView {
	if !s.routerMode() {
		return nil
	}
	now := time.Now()
	b := &s.router
	b.mu.Lock()
	s.ensureRouterWatchesLoadedLocked(ctx)
	out := make([]RouterWatchView, 0, len(b.watches))
	for _, w := range b.watches {
		if w == nil || now.Sub(w.DispatchedAt) > routerWatchTTL {
			continue
		}
		if conv != "" && w.TargetConv != conv {
			continue
		}
		v := RouterWatchView{
			ConversationID: w.TargetConv,
			MachineID:      w.MachineID,
			MachineName:    w.MachineName,
			SessionID:      w.SessionID,
			Label:          w.Label,
			Note:           w.Note,
			DispatchedAt:   w.DispatchedAt,
			LastProgressAt: w.LastProgressAt,
			SawWorking:     w.SawWorking,
			StallStage:     w.StallStage,
		}
		if !w.StalledAt.IsZero() {
			t := w.StalledAt
			v.StalledAt = &t
		}
		out = append(out, v)
	}
	b.mu.Unlock()
	sort.Slice(out, func(i, j int) bool {
		if !out[i].DispatchedAt.Equal(out[j].DispatchedAt) {
			return out[i].DispatchedAt.After(out[j].DispatchedAt)
		}
		return out[i].SessionID < out[j].SessionID
	})
	return out
}

func (s *Service) toolAgentWatch(ctx context.Context, self string, args json.RawMessage) (string, error) {
	if !s.routerMode() {
		return "", fmt.Errorf("agent_watch is only available in Router mode")
	}
	var a struct {
		Machine   string `json:"machine"`
		SessionID string `json:"session_id"`
		Note      string `json:"note"`
	}
	_ = json.Unmarshal(args, &a)
	am, c, err := s.findAgent(ctx, a.Machine, a.SessionID)
	if err != nil {
		return "", err
	}
	if c.Assistant {
		return "", fmt.Errorf("that is an assistant conversation, not an independent coding agent")
	}
	working := c.Status == proto.StatusWorking || c.Starting
	label := routerAgentLabel(c, c.Cwd)
	s.routerWatchAgentWithNote(ctx, self, am.ID, am.Name, c.SessionID, label, a.Note, c.UpdatedAt, working)
	statusText := string(c.Status)
	if statusText == "" {
		statusText = string(c.State)
	}
	return fmt.Sprintf("Watching %s on %s (`%s/%s`, current status: %s). No message was sent to the agent; you will receive an automatic [Agent 进展] update when it finishes, needs input, errors, or stalls.",
		label, am.Name, am.ID, c.SessionID, cmp.Or(statusText, "unknown")), nil
}

func (s *Service) toolAgentUnwatch(ctx context.Context, self string, args json.RawMessage) (string, error) {
	if !s.routerMode() {
		return "", fmt.Errorf("agent_unwatch is only available in Router mode")
	}
	var a struct {
		Machine   string `json:"machine"`
		SessionID string `json:"session_id"`
	}
	_ = json.Unmarshal(args, &a)
	sid := strings.TrimSpace(a.SessionID)
	if sid == "" {
		return "", fmt.Errorf("session_id is required")
	}
	machineID := strings.TrimSpace(a.Machine)
	if machineID != "" {
		if am, ok := s.machineByName(ctx, machineID); ok {
			machineID = am.ID
		}
	}
	target := strings.TrimSpace(self)
	if target == "" {
		target = s.settings(ctx).Main
	}
	if !s.routerUnwatchAgent(ctx, target, machineID, sid) {
		return fmt.Sprintf("No active watch found for `%s` in this conversation.", sid), nil
	}
	return fmt.Sprintf("Stopped watching `%s` for this conversation (the agent itself was not touched).", sid), nil
}

// routerSessionsChanged inspects live session updates from any connected machine (Mac desktop apps, devbox/merlin
// herdr, etc.) and triggers a debounced, per-conversation batched wake-up notice when a watched agent completes or blocks.
func (s *Service) routerSessionsChanged(d DeviceSessions) {
	if !s.routerMode() {
		return
	}
	machine := d.MachineID
	if s.devs != nil {
		machine = s.devs.Canonical(machine)
	}
	byID := make(map[string]proto.Session, len(d.Sessions))
	for _, c := range d.Sessions {
		byID[c.SessionID] = c
	}
	now := time.Now().UTC()
	b := &s.router
	b.mu.Lock()
	s.ensureRouterWatchesLoadedLocked(s.runCtx())
	dirty := false
	broadcast := false
	for key, w := range b.watches {
		if now.Sub(w.DispatchedAt) > routerWatchTTL {
			if w.pendingTimer != nil {
				w.pendingTimer.Stop()
			}
			delete(b.watches, key)
			dirty = true
			broadcast = true
			continue
		}
		if w.MachineID != machine {
			continue
		}
		c, present := byID[w.SessionID]
		if !present {
			if w.SawWorking {
				s.armRouterWatchLocked(key, w, "stopped")
			}
			continue
		}
		if c.Title != "" && c.Title != w.Label {
			w.Label = c.Title
			dirty = true
		}
		if c.Status == proto.StatusWorking || c.Starting {
			obsSig := c.Activity + "\x1f" + clipRouterInline(c.LastText, 120)
			progressed := !w.SawWorking ||
				(!c.UpdatedAt.IsZero() && c.UpdatedAt.After(w.LastProgressAt)) ||
				(obsSig != "" && obsSig != w.LastObservedAct)
			if progressed {
				w.LastProgressAt = now
				if !c.UpdatedAt.IsZero() && c.UpdatedAt.After(now) {
					w.LastProgressAt = c.UpdatedAt
				}
				w.LastObservedAct = obsSig
				if w.StallStage > 0 {
					broadcast = true
				}
				w.StallStage = 0
				w.StalledAt = time.Time{}
				dirty = true
			}
			if !w.SawWorking {
				w.SawWorking = true
				dirty = true
				broadcast = true
			}
			if w.pendingTimer != nil {
				w.pendingTimer.Stop()
				w.pendingTimer = nil
			}
			w.pendingState = ""
			continue
		}
		state := ""
		switch {
		case c.State == proto.StateNeedsYou || c.Status == proto.StatusBlocked:
			state = "needs"
		case c.TurnError != "" || c.Status == proto.StatusInterrupted:
			state = "error"
		case c.Status == proto.StatusOffline && w.SawWorking:
			state = "stopped"
		case (w.SawWorking || (!c.UpdatedAt.IsZero() && c.UpdatedAt.After(w.InitialUpdatedAt))) &&
			(c.State == proto.StateUnread || c.State == proto.StateIdle || c.Status == proto.StatusDone || c.Status == proto.StatusIdle):
			state = "done"
		}
		if state != "" {
			s.armRouterWatchLocked(key, w, state)
		}
	}
	var snap []*routerWatch
	if dirty {
		snap = s.snapshotWatchesForSaveLocked()
	}
	b.mu.Unlock()
	if dirty {
		s.persistRouterWatches(s.runCtx(), snap)
	}
	if broadcast {
		s.broadcastRouterWatches(s.runCtx())
	}
}

// routerWatchdogTick runs periodically (30s) in Router mode: hydrates persisted watches, prunes expired entries,
// and emits non-intrusive exponential-backoff stall reminders when a watched working agent makes no progress.
func (s *Service) routerWatchdogTick(ctx context.Context, now time.Time) {
	if !s.routerMode() {
		return
	}
	now = now.UTC()
	b := &s.router
	b.mu.Lock()
	s.ensureRouterWatchesLoadedLocked(ctx)
	dirty := false
	for key, w := range b.watches {
		if now.Sub(w.DispatchedAt) > routerWatchTTL {
			if w.pendingTimer != nil {
				w.pendingTimer.Stop()
			}
			delete(b.watches, key)
			dirty = true
			continue
		}
		if !w.SawWorking || w.pendingState != "" || len(routerStallSchedule) == 0 {
			continue
		}
		if w.StallStage >= len(routerStallSchedule) {
			continue
		}
		base := w.LastProgressAt
		if base.IsZero() {
			base = w.DispatchedAt
		}
		if !w.StalledAt.IsZero() && w.StalledAt.After(base) {
			base = w.StalledAt
		}
		threshold := routerStallSchedule[w.StallStage]
		if now.Sub(base) < threshold {
			continue
		}
		w.StallStage++
		w.StalledAt = now
		dirty = true
		ev := &routerPendingEvent{
			Watch:      *w,
			State:      "stalled",
			StallDur:   now.Sub(cmp.Or(w.LastProgressAt, w.DispatchedAt)),
			ObservedAt: now,
		}
		s.enqueueRouterBatchLocked(w.TargetConv, ev)
	}
	var snap []*routerWatch
	if dirty {
		snap = s.snapshotWatchesForSaveLocked()
	}
	b.mu.Unlock()
	if dirty {
		s.persistRouterWatches(ctx, snap)
		s.broadcastRouterWatches(ctx)
	}
}

func (s *Service) armRouterWatchLocked(key string, w *routerWatch, state string) {
	if w.pendingState == state && w.pendingTimer != nil {
		return
	}
	if w.pendingTimer != nil {
		w.pendingTimer.Stop()
	}
	w.pendingState = state
	delay := routerNoticeDelay
	w.pendingTimer = time.AfterFunc(delay, func() {
		s.settleRouterWatch(key, state)
	})
}

func (s *Service) settleRouterWatch(key, state string) {
	b := &s.router
	b.mu.Lock()
	w := b.watches[key]
	if w == nil || w.pendingState != state {
		b.mu.Unlock()
		return
	}
	snapshot := *w
	w.pendingTimer = nil
	delete(b.watches, key)
	snapList := s.snapshotWatchesForSaveLocked()
	s.enqueueRouterBatchLocked(snapshot.TargetConv, &routerPendingEvent{
		Watch:      snapshot,
		State:      state,
		ObservedAt: time.Now().UTC(),
	})
	b.mu.Unlock()
	s.persistRouterWatches(s.runCtx(), snapList)
	s.broadcastRouterWatches(s.runCtx())
}

func (s *Service) enqueueRouterBatchLocked(targetConv string, ev *routerPendingEvent) {
	b := &s.router
	if b.batches == nil {
		b.batches = map[string]*routerBatch{}
	}
	batch := b.batches[targetConv]
	if batch == nil {
		batch = &routerBatch{}
		b.batches[targetConv] = batch
	}
	// Replace an earlier pending event for the same agent in this batch (keep newest state).
	replaced := false
	for i, existing := range batch.events {
		if existing.Watch.MachineID == ev.Watch.MachineID && existing.Watch.SessionID == ev.Watch.SessionID {
			batch.events[i] = ev
			replaced = true
			break
		}
	}
	if !replaced {
		batch.events = append(batch.events, ev)
	}
	if batch.timer == nil {
		wait := routerBatchWindow
		batch.timer = time.AfterFunc(wait, func() {
			s.flushRouterBatch(targetConv)
		})
	}
}

func routerStatePriority(state string) int {
	switch state {
	case "needs":
		return 5
	case "error":
		return 4
	case "stalled":
		return 3
	case "stopped":
		return 2
	case "done":
		return 1
	default:
		return 0
	}
}

func routerStateLabel(state string, stallDur time.Duration) string {
	switch state {
	case "done":
		return "已完成当前轮次"
	case "needs":
		return "正在等待你确认/回复"
	case "error":
		return "执行出错或中断"
	case "stopped":
		return "已停止"
	case "stalled":
		mins := max(1, int(stallDur.Round(time.Minute)/time.Minute))
		return fmt.Sprintf("持续运行但已约 %d 分钟无新进展（请先 agent_read 检查是否卡住或仍在正常跑长任务）", mins)
	default:
		return state
	}
}

func (s *Service) flushRouterBatch(targetConv string) {
	b := &s.router
	b.mu.Lock()
	batch := b.batches[targetConv]
	if batch == nil || len(batch.events) == 0 {
		delete(b.batches, targetConv)
		b.mu.Unlock()
		return
	}
	events := slices.Clone(batch.events)
	if batch.timer != nil {
		batch.timer.Stop()
	}
	delete(b.batches, targetConv)
	b.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
	defer cancel()

	cfg := s.settings(ctx)
	target := targetConv
	machine := cfg.MachineID
	if target == cfg.Main {
		machine = cfg.mainRouteMachine()
	}
	if target == "" {
		target = cfg.Main
		machine = cfg.mainRouteMachine()
	}
	if target == "" || machine == "" {
		s.logf("router batch: no target conversation for %d event(s)", len(events))
		return
	}

	// Sort most urgent first so blocked/errored agents lead the summary.
	sort.SliceStable(events, func(i, j int) bool {
		return routerStatePriority(events[i].State) > routerStatePriority(events[j].State)
	})

	highestState := events[0].State
	excerptBudget := 1400
	if len(events) > 1 {
		excerptBudget = max(450, 1800/len(events))
	}

	var body strings.Builder
	var titles []string
	var fromID string
	if len(events) == 1 {
		ev := events[0]
		fromID = ev.Watch.SessionID
		titles = append(titles, ev.Watch.Label)
		fmt.Fprintf(&body, "[Agent 进展] %s（%s，session_id: `%s`）%s。",
			ev.Watch.Label, ev.Watch.MachineName, ev.Watch.SessionID, routerStateLabel(ev.State, ev.StallDur))
		if ev.Watch.Note != "" {
			fmt.Fprintf(&body, "\n监听备注：%s", ev.Watch.Note)
		}
		rctx, rcancel := context.WithTimeout(ctx, 12*time.Second)
		if txt, err := s.toolAgentRead(rctx, ev.Watch.MachineID, ev.Watch.SessionID, 2); err == nil {
			if excerpt := clipRouterExcerpt(strings.TrimSpace(txt), excerptBudget); excerpt != "" {
				body.WriteString("\n\n最近对话摘录：\n")
				body.WriteString(excerpt)
			}
		}
		rcancel()
	} else {
		fromID = "batch:" + events[0].Watch.SessionID
		fmt.Fprintf(&body, "[Agent 进展] 共 %d 个监听中的 Agent 有新状态：", len(events))
		for idx, ev := range events {
			titles = append(titles, ev.Watch.Label)
			fmt.Fprintf(&body, "\n\n%d. **%s**（%s，`%s`）— %s",
				idx+1, ev.Watch.Label, ev.Watch.MachineName, ev.Watch.SessionID, routerStateLabel(ev.State, ev.StallDur))
			if ev.Watch.Note != "" {
				fmt.Fprintf(&body, "（备注：%s）", ev.Watch.Note)
			}
			rctx, rcancel := context.WithTimeout(ctx, 8*time.Second)
			if txt, err := s.toolAgentRead(rctx, ev.Watch.MachineID, ev.Watch.SessionID, 1); err == nil {
				if excerpt := clipRouterExcerpt(strings.TrimSpace(txt), excerptBudget); excerpt != "" {
					body.WriteString("\n摘录：\n")
					body.WriteString(excerpt)
				}
			}
			rcancel()
		}
	}

	body.WriteString("\n\n请用不超过 3 行向用户总结核心结论，并在需要时给出 2–3 个明确下一步选项（如需更多细节可先调 `agent_read`；有并行 `tasks/*.md` 时顺手刷新进度）。不要给派活建待办、不要出计划卡。")

	fromTitle := strings.Join(titles, "、")
	if utf8.RuneCountInString(fromTitle) > 40 {
		fromTitle = fmt.Sprintf("%s 等 %d 个 Agent", titles[0], len(titles))
	}
	msg := relayMsg{
		From:      fromID,
		FromTitle: fromTitle,
		Tool:      routerNoticeTool,
		Text:      body.String(),
		At:        time.Now().UTC(),
		State:     highestState,
	}

	c, ok := s.session(ctx, machine, target)
	if !ok || c.Status == proto.StatusWorking || c.Starting || s.relayWaits(target, msg) {
		if s.queueRelay(target, msg) > 0 {
			s.publish(ctx)
			if ok && c.Status != proto.StatusWorking && !c.Starting {
				s.drainRelays(machine, []proto.Session{c})
			}
		}
		return
	}
	if err := s.deliverRelay(ctx, machine, target, msg); err != nil {
		s.logf("router batch to %s: deliver failed: %v; queued", short(target), err)
		if s.queueRelay(target, msg) > 0 {
			s.publish(ctx)
		}
	}
}

// mergeRouterRelayMsg coalesces two queued routerNoticeTool messages targeting the same conversation into one
// batch turn so a busy Super Agent wakes once with every accumulated [Agent 进展] update.
func mergeRouterRelayMsg(existing, incoming relayMsg) relayMsg {
	merged := existing
	if routerStatePriority(incoming.State) > routerStatePriority(existing.State) {
		merged.State = incoming.State
	}
	if incoming.At.After(existing.At) {
		merged.At = incoming.At
	}
	if existing.FromTitle != "" && incoming.FromTitle != "" && !strings.Contains(existing.FromTitle, incoming.FromTitle) {
		combinedTitle := existing.FromTitle + "、" + incoming.FromTitle
		if utf8.RuneCountInString(combinedTitle) > 48 {
			combinedTitle = existing.FromTitle + " 等多个 Agent"
		}
		merged.FromTitle = combinedTitle
	}
	// Strip the duplicated trailing guidance line from the first message before appending the next update.
	const tailHint = "\n\n请用不超过 3 行向用户总结核心结论"
	base := existing.Text
	if idx := strings.LastIndex(base, tailHint); idx > 0 {
		base = strings.TrimSpace(base[:idx])
	}
	merged.Text = base + "\n\n---\n\n" + incoming.Text
	return merged
}

func clipRouterExcerpt(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	// Keep the tail (most recent reply) at a valid UTF-8 boundary.
	start := len(s) - maxBytes
	for start < len(s) && !utf8.RuneStart(s[start]) {
		start++
	}
	return "…\n" + s[start:]
}

func clipRouterInline(s string, maxRunes int) string {
	s = strings.TrimSpace(strings.ReplaceAll(s, "\n", " "))
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes])
}
