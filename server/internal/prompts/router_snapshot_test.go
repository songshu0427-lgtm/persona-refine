package prompts

import (
	"strings"
	"testing"
	"time"
)

func TestRouterModePromptAndSnapshotWatchedAgents(t *testing.T) {
	md := RenderAssistantRouterMD(AssistantClaudeMD{
		Owner:    "宋述斌",
		StateDir: "~/.persona",
		Machines: []AssistantMachine{
			{ID: "arm-devbox", Name: "ARM DevBox", Local: true},
			{ID: "mac-local", Name: "Mac", AgentsOnly: true},
		},
	})
	if len(md) > 5000 {
		t.Fatalf("router_md rendered too large: %d bytes (limit 5000)", len(md))
	}
	for _, want := range []string{"Persona Router", "agent_watch", "agent_unwatch", "对话", "不猜进展", "零侵入"} {
		if !strings.Contains(md, want) {
			t.Fatalf("router_md missing %q:\n%s", want, md)
		}
	}

	snap := RenderSnapshot(Snapshot{
		RouterMode:       true,
		SelfConversation: "agy-conv-123",
		Now:              time.Date(2026, 12, 15, 16, 45, 0, 0, time.UTC),
		Zone:             "Asia/Shanghai",
		Machines:         []SnapshotMachine{{ID: "arm-devbox", Name: "ARM DevBox", Online: true}},
		WatchedAgents: []SnapshotWatchedAgent{
			{
				Machine:    "Mac",
				MachineID:  "mac-local",
				Session:    "agy-worker-9",
				Label:      "Top3000 迭代",
				Status:     "工作中",
				Note:       "跑完回测汇报",
				Stalled:    true,
				ElapsedMin: 22,
			},
		},
		NoPhone:    true,
		NoSchedule: true,
	})
	for _, want := range []string{
		"本对话 ID：`agy-conv-123`",
		"本对话正在盯的 Agents（1 个",
		"Top3000 迭代",
		"mac-local/agy-worker-9",
		"状态=工作中",
		"已盯 22m",
		"⚠ 长时间无更新",
		"备注：跑完回测汇报",
	} {
		if !strings.Contains(snap, want) {
			t.Fatalf("router snapshot missing %q:\n%s", want, snap)
		}
	}

	// Non-router snapshot must stay clean without Router-specific lines.
	plain := RenderSnapshot(Snapshot{
		Now:      time.Date(2026, 12, 15, 16, 45, 0, 0, time.UTC),
		Zone:     "Asia/Shanghai",
		Machines: []SnapshotMachine{{ID: "arm-devbox", Name: "ARM DevBox", Online: true}},
	})
	if strings.Contains(plain, "本对话 ID") || strings.Contains(plain, "本对话正在盯的 Agents") {
		t.Fatalf("non-router snapshot leaked router lines:\n%s", plain)
	}
}
