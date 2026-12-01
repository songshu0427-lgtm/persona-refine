//go:build !windows

package node

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeFakeCodexQueueCLI(t *testing.T, logPath, mode string) string {
	t.Helper()
	cli := filepath.Join(t.TempDir(), "codex")
	script := `#!/usr/bin/env python3
import json, sys

log_path = ` + `"` + logPath + `"` + `
mode = ` + `"` + mode + `"` + `

if len(sys.argv) >= 3 and sys.argv[1] == "queue" and sys.argv[2] == "--help":
    print("Usage: codex queue --thread <THREAD> --message <TEXT>")
    sys.exit(0)
if len(sys.argv) < 2 or sys.argv[1] != "app-server":
    sys.exit(1)

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    method = msg.get("method", "")
    rid = msg.get("id")
    with open(log_path, "a") as lf:
        lf.write(json.dumps(msg) + "\n")
    if method == "initialized":
        continue
    if method == "initialize":
        caps = (msg.get("params") or {}).get("capabilities") or {}
        if not caps.get("experimentalApi"):
            print(json.dumps({"id": rid, "error": {"code": -32600, "message": "experimentalApi required"}}), flush=True)
        else:
            print(json.dumps({"id": rid, "result": {"userAgent": "fake"}}), flush=True)
    elif method == "thread/queue/list":
        if mode == "unsupported":
            print(json.dumps({"id": rid, "error": {"code": -32601, "message": "method not found"}}), flush=True)
        elif mode == "pending":
            print(json.dumps({"id": rid, "result": {"data": [{"id": "q-existing", "clientUserMessageId": "cid-retry"}], "nextCursor": None}}), flush=True)
        else:
            print(json.dumps({"id": rid, "result": {"data": [], "nextCursor": None}}), flush=True)
    elif method == "thread/queue/add":
        p = msg.get("params") or {}
        print(json.dumps({"id": rid, "result": {"queuedSubmission": {"id": "q-1", "clientUserMessageId": p.get("clientUserMessageId", "")}}}), flush=True)
`
	if err := os.WriteFile(cli, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return cli
}

func TestCodexDesktopPrefersNativeQueueOverLiveBus(t *testing.T) {
	const threadID = "01a1d2fa-33c7-70a2-bc21-64cc03c79a33"
	home, bus := startFakeCodexBus(t, threadID)
	logPath := filepath.Join(t.TempDir(), "rpc.jsonl")
	cli := writeFakeCodexQueueCLI(t, logPath, "ok")

	oldQueueCLI := codexDesktopQueueCLI
	oldOpenQueue := openCodexQueueThread
	codexDesktopQueueCLI = func(h string) string {
		if h == home {
			return cli
		}
		return ""
	}
	opened := 0
	openCodexQueueThread = func(_ context.Context, _ string, _ codexSource) error {
		opened++
		return nil
	}
	t.Cleanup(func() {
		codexDesktopQueueCLI = oldQueueCLI
		openCodexQueueThread = oldOpenQueue
	})

	rollout := filepath.Join(home, "rollout.jsonl")
	if err := os.WriteFile(rollout, []byte(`{"type":"event_msg","payload":{"type":"task_started"}}`+"\n"+`{"type":"event_msg","payload":{"type":"task_complete"}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	n := &Node{dir: t.TempDir()}

	// Idle thread: routes via native thread/queue/add (NOT legacy ipc.sock bus) and does not report queued=true.
	ctx, queued := withSendQueued(context.WithValue(context.Background(), sendTraceKey{}, "cid-idle"))
	if err := n.sendCodexDesktop(ctx, codexSource{home: home, thread: threadID, path: rollout}, "hello native", nil); err != nil {
		t.Fatalf("idle sendCodexDesktop: %v", err)
	}
	if *queued {
		t.Fatal("idle native queue send should not report queued=true")
	}
	if opened != 1 {
		t.Fatalf("openCodexQueueThread calls = %d, want 1", opened)
	}
	select {
	case p := <-bus.turns:
		t.Fatalf("legacy bus received turn when native queue was available: %v", p)
	default:
	}

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	var addParams map[string]any
	for _, line := range lines {
		var m map[string]any
		if json.Unmarshal([]byte(line), &m) == nil && m["method"] == "thread/queue/add" {
			addParams, _ = m["params"].(map[string]any)
		}
	}
	if addParams == nil || addParams["threadId"] != threadID || addParams["clientUserMessageId"] != "cid-idle" {
		t.Fatalf("unexpected thread/queue/add params: %v", addParams)
	}

	// Busy thread: still routes via native thread/queue/add and DOES report queued=true.
	if err := os.WriteFile(rollout, []byte(`{"type":"event_msg","payload":{"type":"task_started"}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	ctxBusy, queuedBusy := withSendQueued(context.WithValue(context.Background(), sendTraceKey{}, "cid-busy"))
	if err := n.sendCodexDesktop(ctxBusy, codexSource{home: home, thread: threadID, path: rollout}, "while working", nil); err != nil {
		t.Fatalf("busy sendCodexDesktop: %v", err)
	}
	if !*queuedBusy {
		t.Fatal("busy native queue send should report queued=true")
	}
}

func TestCodexDesktopNativeQueueDeduplicatesRetryAndFallsBackWhenUnsupported(t *testing.T) {
	const threadID = "01a1d2fa-33c7-70a2-bc21-64cc03c79a44"
	home, bus := startFakeCodexBus(t, threadID)

	oldQueueCLI := codexDesktopQueueCLI
	oldOpenQueue := openCodexQueueThread
	openCodexQueueThread = func(_ context.Context, _ string, _ codexSource) error { return nil }
	t.Cleanup(func() {
		codexDesktopQueueCLI = oldQueueCLI
		openCodexQueueThread = oldOpenQueue
	})

	n := &Node{dir: t.TempDir()}

	// 1. Idempotent retry: thread/queue/list already contains clientUserMessageId -> skips thread/queue/add.
	logRetry := filepath.Join(t.TempDir(), "retry.jsonl")
	cliRetry := writeFakeCodexQueueCLI(t, logRetry, "pending")
	codexDesktopQueueCLI = func(h string) string {
		if h == home {
			return cliRetry
		}
		return ""
	}
	ctxRetry, queuedRetry := withSendQueued(context.WithValue(context.Background(), sendTraceKey{}, "cid-retry"))
	if err := n.sendCodexDesktop(ctxRetry, codexSource{home: home, thread: threadID}, "retry me", nil); err != nil {
		t.Fatalf("retry send: %v", err)
	}
	if !*queuedRetry {
		t.Fatal("pending retry should report queued=true")
	}
	retryLog, _ := os.ReadFile(logRetry)
	if strings.Contains(string(retryLog), `"thread/queue/add"`) {
		t.Fatalf("duplicate thread/queue/add called on pending retry: %s", retryLog)
	}

	// 2. Unsupported queue on older build with live legacy bus: falls back to hardened thread-follower-start-turn.
	logUnsupported := filepath.Join(t.TempDir(), "unsupported.jsonl")
	cliUnsupported := writeFakeCodexQueueCLI(t, logUnsupported, "unsupported")
	codexDesktopQueueCLI = func(h string) string {
		if h == home {
			return cliUnsupported
		}
		return ""
	}
	// Reset thread start grace so the fallback sends immediately.
	codexDesktopQueue.thread(codexSource{home: home, thread: threadID}).startedAt = (codexDesktopThread{}).startedAt

	ctxFallback := context.WithValue(context.Background(), sendTraceKey{}, "cid-fallback")
	if err := n.sendCodexDesktop(ctxFallback, codexSource{home: home, thread: threadID}, "fallback msg", nil); err != nil {
		t.Fatalf("fallback send: %v", err)
	}
	p := <-bus.turns
	ts := p["turnStart"].(map[string]any)
	req := ts["request"].(map[string]any)
	ctxObj := ts["context"].(map[string]any)
	if req["turnTrigger"] != "composer" || req["clientUserMessageId"] != "cid-fallback" {
		t.Fatalf("fallback request = %v", req)
	}
	if ctxObj["inheritThreadSettings"] != true || ctxObj["useAppServerPermissionDefault"] != true {
		t.Fatalf("fallback context = %v", ctxObj)
	}
}

func TestCodexDesktopInterruptedThreadBypassesPausedNativeQueue(t *testing.T) {
	const threadID = "01a1d2fa-33c7-70a2-bc21-64cc03c79a55"
	home, bus := startFakeCodexBus(t, threadID)
	logPath := filepath.Join(t.TempDir(), "rpc.jsonl")
	cli := writeFakeCodexQueueCLI(t, logPath, "ok")

	oldQueueCLI := codexDesktopQueueCLI
	oldOpenQueue := openCodexQueueThread
	codexDesktopQueueCLI = func(h string) string {
		if h == home {
			return cli
		}
		return ""
	}
	openCodexQueueThread = func(_ context.Context, _ string, _ codexSource) error { return nil }
	t.Cleanup(func() {
		codexDesktopQueueCLI = oldQueueCLI
		openCodexQueueThread = oldOpenQueue
	})

	rollout := filepath.Join(home, "rollout.jsonl")
	if err := os.WriteFile(rollout, []byte(`{"type":"event_msg","payload":{"type":"task_started"}}`+"\n"+`{"type":"event_msg","payload":{"type":"turn_aborted","reason":"interrupted"}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	n := &Node{dir: t.TempDir()}

	// Last turn was interrupted: Codex Desktop pauses serverQueue auto-drain, so send directly over the live bus.
	ctx, queued := withSendQueued(context.WithValue(context.Background(), sendTraceKey{}, "cid-after-stop"))
	if err := n.sendCodexDesktop(ctx, codexSource{home: home, thread: threadID, path: rollout}, "continue after stop", nil); err != nil {
		t.Fatalf("post-interrupt sendCodexDesktop: %v", err)
	}
	if *queued {
		t.Fatal("direct post-interrupt bus send should not report queued=true")
	}
	p := <-bus.turns
	req := p["turnStart"].(map[string]any)["request"].(map[string]any)
	if req["clientUserMessageId"] != "cid-after-stop" || req["turnTrigger"] != "composer" {
		t.Fatalf("unexpected bus turnStart request: %v", req)
	}
	if _, err := os.Stat(logPath); err == nil {
		raw, _ := os.ReadFile(logPath)
		t.Fatalf("native queue should not be used while thread is paused after interrupt: %s", raw)
	}

	// Once a new turn completes normally, subsequent sends return to the native queue.
	f, err := os.OpenFile(rollout, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(`{"type":"event_msg","payload":{"type":"task_started"}}` + "\n" + `{"type":"event_msg","payload":{"type":"task_complete"}}` + "\n"); err != nil {
		f.Close()
		t.Fatal(err)
	}
	f.Close()
	codexDesktopQueue.thread(codexSource{home: home, thread: threadID}).startedAt = (codexDesktopThread{}).startedAt

	ctxNext, queuedNext := withSendQueued(context.WithValue(context.Background(), sendTraceKey{}, "cid-resumed"))
	if err := n.sendCodexDesktop(ctxNext, codexSource{home: home, thread: threadID, path: rollout}, "back to native queue", nil); err != nil {
		t.Fatalf("post-complete sendCodexDesktop: %v", err)
	}
	if *queuedNext {
		t.Fatal("idle post-complete native queue send should not report queued=true")
	}
	raw, err := os.ReadFile(logPath)
	if err != nil || !strings.Contains(string(raw), `"cid-resumed"`) {
		t.Fatalf("expected native queue send after completion, log=%q err=%v", raw, err)
	}
}
