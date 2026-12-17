package node

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/nwverse/persona/server/internal/host"
	"github.com/nwverse/persona/server/internal/proto"
	"github.com/nwverse/persona/server/internal/transcript"
)

// Codex App and other non-pane app-server threads (no herdr PaneID):
//  1. Rollout-backed request_user_input_async questions surface as interactive cards and answer via turn/start or turn/steer.
//  2. Active, blocked, or async-question threads auto-join passively (excludeTurns=true, remember=false), surfacing
//     approval / blocking-question serverRequests and enabling Approve + Interrupt without joining quiet idle chats.

func TestCodexAppRemoteAsyncQuestionCardAndSteerReply(t *testing.T) {
	n := remoteTestNode(t)
	old := codexPoll
	codexPoll = 10 * time.Millisecond
	t.Cleanup(func() { codexPoll = old })

	home := canonicalCodexHome(filepath.Join(n.home, ".codex"), n.home)
	day := time.Now()
	dir := filepath.Join(home, "sessions", day.Format("2006"), day.Format("01"), day.Format("02"))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "rollout-2026-12-17T15-15-11-"+remoteRaw+".jsonl")
	meta := strings.Replace(cxMeta, cxID, remoteRaw, 1)
	// Include both an async question and a blocking overlay call: non-pane threads must only surface async cards here
	// (blocking request_user_input comes through app-server serverRequest once joined, never via terminal keystrokes).
	if err := os.WriteFile(path, []byte(cxToday(meta+"\n"+cxAsyncCall+"\n"+cxSyncCall)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	f, c := connectRemoteFixture(t, n, home, "discovered-desktop", remoteRaw)
	f.active = true
	f.response = func(method string, p map[string]any) (any, bool) {
		if method == "thread/read" && p["includeTurns"] == true {
			return map[string]any{"thread": map[string]any{
				"id": remoteRaw, "status": map[string]any{"type": "active", "activeFlags": []string{}},
				"turns": []map[string]any{{"id": "turn-live-1", "status": "inProgress"}},
			}}, true
		}
		return nil, false
	}
	c.mu.Lock()
	th := c.threads[remoteRaw]
	th.path = path
	th.status = proto.StatusWorking
	c.threads[remoteRaw] = th
	c.mu.Unlock()
	n.registerCodex(home, remoteRaw, path)

	// No herdr pane in n.agents at all (pure Codex App / remote thread).
	cards := n.codexCardsNow(context.Background(), "")
	if len(cards) != 1 || cards[0].ask == nil || !cards[0].ask.Async || cards[0].pane != "" {
		t.Fatalf("expected 1 non-pane async card, got %+v", cards)
	}
	if cards[0].ix.SessionID != remoteRaw || cards[0].ix.ToolName != "request_user_input_async" {
		t.Fatalf("unexpected card metadata: %+v", cards[0].ix)
	}

	// Answering while working joins passively and steers the native <send_user_message_question_reply> envelope into the live turn.
	go func() {
		for i := 0; i < 200 && len(f.sent("turn/steer")) == 0; i++ {
			time.Sleep(10 * time.Millisecond)
		}
		if s := f.sent("turn/steer"); len(s) > 0 {
			appendLine(t, path, cxUserLine(inputText(s[0])))
		}
	}()
	err := n.codexAnswer(context.Background(), remoteRaw, cards[0].ix.ID, proto.Resolution{
		Answers: map[string]string{"Which color should the banner be?": "Blue"},
	})
	if err != nil {
		t.Fatalf("codexAnswer on non-pane Codex App async card: %v", err)
	}
	steers := f.sent("turn/steer")
	if len(steers) != 1 {
		t.Fatalf("expected 1 turn/steer, got %d", len(steers))
	}
	want := transcript.CodexReplyMessage([]transcript.CodexReply{{
		QuestionItemID: transcript.QuestionItemID("call_a1", 0),
		Question:       "Which color should the banner be?",
		Answer:         "Blue",
	}})
	if got := inputText(steers[0]); got != want {
		t.Errorf("steered %q, want %q", got, want)
	}
	if steers[0]["expectedTurnId"] != "turn-live-1" {
		t.Errorf("expectedTurnId = %v, want turn-live-1", steers[0]["expectedTurnId"])
	}
}

func TestCodexJoinRemotesActiveBlockedAndAsyncSkipsIdleAndSubagent(t *testing.T) {
	n := remoteTestNode(t)
	fh := withFakeHub(t, n)
	yes := true
	fh.mu.Lock()
	fh.answer = func(proto.Interaction) proto.Resolution { return proto.Resolution{Allow: &yes} }
	fh.mu.Unlock()

	home := canonicalCodexHome(filepath.Join(n.home, ".codex"), n.home)
	const (
		blockedID  = "01950000-0000-7000-8000-0000000000a1"
		idleID     = "01950000-0000-7000-8000-0000000000a2"
		subagentID = "01950000-0000-7000-8000-0000000000a3"
		botmuxID   = "01950000-0000-7000-8000-0000000000a4"
		asyncIdle  = "01950000-0000-7000-8000-0000000000a5"
	)

	day := time.Now()
	dir := filepath.Join(home, "sessions", day.Format("2006"), day.Format("01"), day.Format("02"))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	asyncPath := filepath.Join(dir, "rollout-2026-12-17T15-20-00-"+asyncIdle+".jsonl")
	meta := strings.Replace(cxMeta, cxID, asyncIdle, 1)
	if err := os.WriteFile(asyncPath, []byte(cxToday(meta+"\n"+cxAsyncCall)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	f, c := connectRemoteFixture(t, n, home, "discovered-desktop", blockedID, idleID, subagentID, botmuxID, asyncIdle)
	c.mu.Lock()
	tBlocked := c.threads[blockedID]
	tBlocked.status = proto.StatusBlocked
	c.threads[blockedID] = tBlocked

	tIdle := c.threads[idleID]
	tIdle.status = proto.StatusDone
	c.threads[idleID] = tIdle

	tSub := c.threads[subagentID]
	tSub.status = proto.StatusWorking
	tSub.parent = blockedID
	c.threads[subagentID] = tSub

	tBot := c.threads[botmuxID]
	tBot.status = proto.StatusWorking
	c.threads[botmuxID] = tBot

	tAsync := c.threads[asyncIdle]
	tAsync.status = proto.StatusDone
	tAsync.path = asyncPath
	c.threads[asyncIdle] = tAsync
	c.mu.Unlock()

	n.mu.Lock()
	n.agents[botmuxID] = host.Agent{Agent: "codex", PaneID: "botmux:chat-1", Cwd: home, AgentStatus: proto.StatusWorking}
	n.mu.Unlock()

	// Seed rollout cache for asyncIdle via codexCardsNow (just like watchCodexCards does before joinCodexRemotes).
	cards := n.codexCardsNow(context.Background(), "")
	if len(cards) != 1 || cards[0].ix.SessionID != asyncIdle {
		t.Fatalf("expected async card for %s, got %+v", asyncIdle, cards)
	}

	n.joinCodexRemotes(context.Background())
	waitFor(t, "blocked thread joined", func() bool { return n.codexJoined(blockedID) })
	waitFor(t, "async-ask thread joined", func() bool { return n.codexJoined(asyncIdle) })
	time.Sleep(60 * time.Millisecond)

	if n.codexJoined(idleID) {
		t.Errorf("quiet idle thread %s should not be auto-joined", idleID)
	}
	if n.codexJoined(subagentID) {
		t.Errorf("subagent %s should not be auto-joined", subagentID)
	}
	if n.codexJoined(botmuxID) {
		t.Errorf("botmux pane %s should not be auto-joined", botmuxID)
	}
	// Passive join must not mutate persisted Joined config.
	if cfg := n.codexInventory(); len(cfg.Joined) != 0 {
		t.Errorf("auto-join persisted config.Joined = %v, want empty", cfg.Joined)
	}

	// Verify capabilities on blocked thread: both Approve and Interrupt must be true even when t.turn == "".
	var gotBlocked, gotSub *proto.Session
	for _, s := range n.codexSessions(map[string]bool{}) {
		s := s
		switch s.SessionID {
		case blockedID:
			gotBlocked = &s
		case subagentID:
			gotSub = &s
		}
	}
	if gotBlocked == nil || gotBlocked.Capabilities == nil || !gotBlocked.Capabilities.Approve || !gotBlocked.Capabilities.Interrupt {
		t.Fatalf("blocked remote session capabilities = %+v, want Approve=true Interrupt=true", gotBlocked)
	}
	if gotSub == nil || gotSub.Capabilities == nil || gotSub.Capabilities.Interrupt || gotSub.Capabilities.Approve {
		t.Fatalf("subagent capabilities = %+v, want Approve=false Interrupt=false", gotSub)
	}

	// Approval serverRequest on the auto-joined Codex App thread surfaces as a card and replies through app-server.
	f.push(map[string]any{
		"id":     42,
		"method": "item/commandExecution/requestApproval",
		"params": map[string]any{"threadId": blockedID, "itemId": "cmd-42", "command": "ls -la", "reason": "inspect dir"},
	})
	waitFor(t, "approval card delivered", func() bool { return len(fh.interactions()) == 1 })
	waitFor(t, "approval answered", func() bool { return f.replyCount() == 1 })
}
