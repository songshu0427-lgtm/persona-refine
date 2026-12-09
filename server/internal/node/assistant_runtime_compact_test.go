package node

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/nwverse/persona/server/internal/proto"
)

func TestIsRuntimeCompactCommand(t *testing.T) {
	cases := []struct {
		text   string
		images []proto.Image
		want   bool
	}{
		{"/compact", nil, true},
		{"  /compact  ", nil, true},
		{"/COMPACT focus on recent tasks", nil, true},
		{"/compact\nkeep errors", nil, true},
		{"/compaction", nil, false},
		{"please /compact", nil, false},
		{"/compact", []proto.Image{{Data: "abc"}}, false},
		{"hello", nil, false},
	}
	for _, tc := range cases {
		if got := isRuntimeCompactCommand(tc.text, tc.images); got != tc.want {
			t.Fatalf("isRuntimeCompactCommand(%q, imgs=%d) = %v, want %v", tc.text, len(tc.images), got, tc.want)
		}
	}
}

func TestAssistantRuntimeCompactAndSlashPassthrough(t *testing.T) {
	n, hub := runtimeNode(t)
	assistantHub(hub)
	host := dialRuntime(t, n, map[string]any{
		"runtime":  "agy",
		"name":     "Antigravity",
		"agent":    "agy",
		"launcher": "agy",
		"caps":     map[string]any{"start": true, "send": true, "interrupt": true, "assistant": true},
	})
	cwd := filepath.Join(n.home, ".persona", "assistant")
	sid := "agy-cc1bf71a-8fef-4427-a63e-294a7ea3d0a8"
	host.answer = func(method string, params json.RawMessage) (any, error) {
		if method == "session.start" {
			return map[string]any{"session": map[string]any{"session_id": sid, "cwd": cwd, "status": "idle"}}, nil
		}
		return map[string]any{"ok": true}, nil
	}

	// Start the agy assistant conversation via assistant.send (first message carries context).
	if _, err := nodeCall(t, n, "assistant.send", map[string]any{"launcher": "agy", "cwd": cwd, "text": "hello"}); err != nil {
		t.Fatal(err)
	}
	if !n.runtimeAssistant(sid) {
		t.Fatalf("expected %s to be recognized as a runtime assistant", sid)
	}
	pushSessions := func(status string, rev int64, turnErr string) {
		if err := host.peer.Notify("runtime.sessions", map[string]any{
			"sessions": []map[string]any{{
				"session_id": sid,
				"cwd":        cwd,
				"status":     status,
				"rev":        rev,
				"turn_error": turnErr,
				"updated_at": time.Now().UTC().Format(time.RFC3339Nano),
			}},
		}); err != nil {
			t.Fatal(err)
		}
	}
	pushSessions(proto.StatusIdle, 1, "")
	waitFor(t, "runtime session listed", func() bool {
		for _, s := range hub.lastList() {
			if s.SessionID == sid && s.Status == proto.StatusIdle {
				return true
			}
		}
		return false
	})

	// 1. Busy runtime refuses manual compaction.
	pushSessions(proto.StatusWorking, 2, "")
	waitFor(t, "session working", func() bool {
		for _, s := range hub.lastList() {
			if s.SessionID == sid && s.Status == proto.StatusWorking {
				return true
			}
		}
		return false
	})
	if code := refusalCode(n.assistantCompact(context.Background(), sid, false)); code != "busy" {
		t.Fatalf("expected busy refusal while working, got %q", code)
	}

	// 2. Idle runtime accepts assistantCompact (onlyRunning=true still refuses not_running).
	pushSessions(proto.StatusIdle, 3, "")
	waitFor(t, "session idle", func() bool {
		for _, s := range hub.lastList() {
			if s.SessionID == sid && s.Status == proto.StatusIdle {
				return true
			}
		}
		return false
	})
	if code := refusalCode(n.assistantCompact(context.Background(), sid, true)); code != "not_running" {
		t.Fatalf("expected not_running refusal for onlyRunning=true, got %q", code)
	}
	if err := n.assistantCompact(context.Background(), sid, false); err != nil {
		t.Fatalf("assistantCompact failed: %v", err)
	}
	// Concurrent second request is refused with "compacting".
	if code := refusalCode(n.assistantCompact(context.Background(), sid, false)); code != "compacting" {
		t.Fatalf("expected compacting refusal while running, got %q", code)
	}

	// Verify session.send received bare "/compact" with NO context field.
	sends := host.got("session.send")
	if len(sends) != 2 {
		t.Fatalf("expected 2 sends, got %d", len(sends))
	}
	var compactPayload map[string]any
	_ = json.Unmarshal(sends[1], &compactPayload)
	if compactPayload["text"] != "/compact" {
		t.Fatalf("compact text = %v, want /compact", compactPayload["text"])
	}
	if _, hasCtx := compactPayload["context"]; hasCtx {
		t.Fatalf("compact send must not include context wrapper, got %s", sends[1])
	}

	// Verify sessions() exposes Compaction.State == running while active.
	waitFor(t, "compaction running on listed session", func() bool {
		for _, s := range hub.lastList() {
			if s.SessionID == sid && s.Compaction != nil && s.Compaction.State == proto.CompactionRunning {
				return true
			}
		}
		return false
	})

	// Runtime transitions working -> idle: compaction settles to "done".
	pushSessions(proto.StatusWorking, 4, "")
	pushSessions(proto.StatusIdle, 5, "")
	waitFor(t, "compaction settled done", func() bool {
		for _, s := range hub.lastList() {
			if s.SessionID == sid && s.Compaction != nil && s.Compaction.State == proto.CompactionDone && s.Compaction.Error == "" {
				return true
			}
		}
		return false
	})

	// 3. Direct user "/compact keep key points" in chat box bypasses <persona-context> wrapper too.
	if _, err := nodeCall(t, n, "session.send", map[string]any{"session_id": sid, "text": "  /compact keep key points  "}); err != nil {
		t.Fatalf("session.send /compact failed: %v", err)
	}
	sends = host.got("session.send")
	if len(sends) != 3 {
		t.Fatalf("expected 3 sends, got %d", len(sends))
	}
	var slashPayload map[string]any
	_ = json.Unmarshal(sends[2], &slashPayload)
	if slashPayload["text"] != "/compact keep key points" {
		t.Fatalf("slash compact text = %v", slashPayload["text"])
	}
	if _, hasCtx := slashPayload["context"]; hasCtx {
		t.Fatalf("direct /compact must not include context wrapper, got %s", sends[2])
	}

	// Next ordinary message after compaction gets a fresh full snapshot again (contextCompacted cleared ctxSent).
	if _, err := nodeCall(t, n, "session.send", map[string]any{"session_id": sid, "text": "after compact"}); err != nil {
		t.Fatalf("session.send after compact failed: %v", err)
	}
	sends = host.got("session.send")
	var afterPayload struct {
		Text    string `json:"text"`
		Context string `json:"context"`
	}
	_ = json.Unmarshal(sends[3], &afterPayload)
	if afterPayload.Text != "after compact" || !strings.Contains(afterPayload.Context, "在线电脑：测试机") {
		t.Fatalf("expected fresh full snapshot after compaction, got text=%q context=%q", afterPayload.Text, afterPayload.Context)
	}
}
