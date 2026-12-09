package node

import (
	"context"
	"strings"
	"time"

	"github.com/nwverse/persona/server/internal/proto"
	"github.com/nwverse/persona/server/internal/rpc"
)

// isRuntimeCompactCommand reports whether a user message to a runtime assistant is a /compact slash command
// ("/compact" or "/compact <prompt>", with no attached images). Such messages must go to the runtime without a
// leading <persona-context> block so the runtime (e.g. Antigravity `agy acp`) recognizes the slash command at byte 0.
func isRuntimeCompactCommand(text string, images []proto.Image) bool {
	if len(images) > 0 {
		return false
	}
	trimmed := strings.TrimSpace(text)
	const cmd = "/compact"
	if len(trimmed) < len(cmd) || !strings.EqualFold(trimmed[:len(cmd)], cmd) {
		return false
	}
	if len(trimmed) == len(cmd) {
		return true
	}
	switch trimmed[len(cmd)] {
	case ' ', '\t', '\r', '\n':
		return true
	default:
		return false
	}
}

type runtimeCompaction struct {
	runtime       *runtimeConn
	state         *proto.Compaction
	prevStatus    string
	prevUpdatedAt time.Time
	revision      int64
	turnError     string
	sawWork       bool
	settled       chan string
}

func (c *runtimeCompaction) settle(failure string) {
	if c == nil || c.state == nil || c.state.State != proto.CompactionRunning {
		return
	}
	select {
	case c.settled <- failure:
	default:
	}
}

func (c *runtimeCompaction) observe(row proto.Session) {
	if c == nil || c.state == nil || c.state.State != proto.CompactionRunning {
		return
	}
	switch row.Status {
	case proto.StatusWorking, proto.StatusBlocked:
		c.sawWork = true
	case proto.StatusIdle, proto.StatusDone:
		if c.sawWork || row.Rev != c.revision || !row.UpdatedAt.Equal(c.prevUpdatedAt) || row.TurnError != c.turnError {
			c.settle(row.TurnError)
		}
	}
}

func (b *runtimeRegistry) compacting(id string) bool {
	if b == nil || id == "" {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.compactingLocked(id)
}

func (b *runtimeRegistry) compactingLocked(id string) bool {
	c := b.compactions[id]
	return c != nil && c.state != nil && c.state.State == proto.CompactionRunning
}

// compactionOf returns a snapshot copy of the latest runtime compaction state for id, or nil.
func (b *runtimeRegistry) compactionOf(id string) *proto.Compaction {
	if b == nil || id == "" {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	c := b.compactions[id]
	if c == nil || c.state == nil {
		return nil
	}
	cp := *c.state
	return &cp
}

func (b *runtimeRegistry) beginCompaction(host *runtimeConn, id string, onlyRunning bool) (*runtimeCompaction, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.compactingLocked(id) {
		return nil, refusal("compacting", "正在压缩", nil)
	}
	var row proto.Session
	if host != nil {
		row, _ = host.row(id)
	}
	if row.Starting || row.Status == proto.StatusWorking || row.Status == proto.StatusBlocked {
		return nil, refusal("busy", "正在回答，等这一轮结束再压缩", nil)
	}
	if onlyRunning {
		return nil, refusal("not_running", "这个对话的进程没有在运行，不为压缩启动它", nil)
	}
	prevStatus := row.Status
	if prevStatus != proto.StatusIdle && prevStatus != proto.StatusDone {
		prevStatus = ""
	}
	compaction := &runtimeCompaction{
		runtime:       host,
		prevStatus:    prevStatus,
		prevUpdatedAt: row.UpdatedAt,
		revision:      row.Rev,
		turnError:     row.TurnError,
		settled:       make(chan string, 1),
		state:         &proto.Compaction{State: proto.CompactionRunning, StartedAt: time.Now().UTC()},
	}
	if b.compactions == nil {
		b.compactions = map[string]*runtimeCompaction{}
	}
	b.compactions[id] = compaction
	return compaction, nil
}

// observeCompactionLocked updates any in-flight runtime compaction when a session row push arrives. Callers hold b.mu.
func (b *runtimeRegistry) observeCompactionLocked(h *runtimeConn, row proto.Session) {
	c := b.compactions[row.SessionID]
	if c == nil || c.runtime != h {
		return
	}
	c.observe(row)
}

// disconnectCompactionsLocked settles any in-flight compactions owned by a runtime that disconnected. Callers hold b.mu.
func (b *runtimeRegistry) disconnectCompactionsLocked(h *runtimeConn) {
	for _, c := range b.compactions {
		if c != nil && c.runtime == h && c.state != nil && c.state.State == proto.CompactionRunning {
			c.settle("runtime 连接已断开")
		}
	}
}

// assistantCompactRuntime compacts an assistant conversation managed by an agent runtime (such as Antigravity `agy`)
// by sending a bare "/compact" prompt without a leading <persona-context> block and tracking completion via session pushes.
func (n *Node) assistantCompactRuntime(ctx context.Context, id string, onlyRunning bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if n.runtimes == nil {
		return errRuntimeAway("")
	}
	defer n.assistantLife.lock(id)()
	if err := ctx.Err(); err != nil {
		return err
	}
	host, label, _ := n.runtimes.belongs(id)
	if host == nil {
		if label == "" {
			if st, ok := n.state.get(id); ok && st.Launcher != "" {
				label = st.Launcher
			} else {
				label, _, _ = strings.Cut(id, "-")
			}
		}
		return errRuntimeAway(label)
	}
	compaction, err := n.runtimes.beginCompaction(host, id, onlyRunning)
	if err != nil {
		return err
	}
	n.notifySessionsSoon()

	params := map[string]any{
		"session_id": id,
		"text":       "/compact",
		"assistant":  true,
	}
	if m := n.assistantModeOf(id); m != "" {
		params["mode"] = m
	}

	callCtx, cancel := context.WithTimeout(ctx, runtimeCallTimeout)
	defer cancel()
	var reply struct {
		Queued bool `json:"queued"`
	}
	if err := host.peer.Call(callCtx, "session.send", params, &reply); err != nil {
		n.finishRuntimeCompaction(id, compaction, "没能开始压缩："+err.Error())
		if isRPCError(err) {
			return err
		}
		return err
	}
	n.contextCompacted(id)
	if reply.Queued {
		const msg = "压缩请求已排队，无法跟踪完成状态"
		n.finishRuntimeCompaction(id, compaction, msg)
		return &rpc.Error{Code: "compaction_queued", Message: msg}
	}
	n.logger.Printf("assistant %s: compacting in runtime %s", short(id), host.label())
	var peerDone <-chan struct{}
	if host.peer != nil {
		peerDone = host.peer.Done()
	}
	go n.awaitRuntimeCompaction(id, compaction, peerDone)
	return nil
}

func (n *Node) awaitRuntimeCompaction(id string, compaction *runtimeCompaction, peerDone <-chan struct{}) {
	timer := time.NewTimer(assistantCompactTimeout)
	defer timer.Stop()
	var failure string
	select {
	case failure = <-compaction.settled:
	case <-peerDone:
		failure = "runtime 连接已断开"
	case <-timer.C:
		failure = "压缩超时"
	}
	n.finishRuntimeCompaction(id, compaction, failure)
}

func (n *Node) finishRuntimeCompaction(id string, compaction *runtimeCompaction, failure string) {
	b := n.runtimes
	if b != nil {
		b.mu.Lock()
		if compaction.state != nil && compaction.state.State == proto.CompactionRunning {
			finished := *compaction.state
			now := time.Now().UTC()
			finished.FinishedAt = &now
			finished.State, finished.Error = proto.CompactionDone, ""
			if failure != "" {
				finished.State, finished.Error = proto.CompactionFailed, failure
			}
			compaction.state = &finished
		}
		compaction.runtime = nil
		b.mu.Unlock()
	}
	if failure != "" {
		n.logger.Printf("assistant %s: runtime compaction failed: %s", short(id), failure)
	}
	n.notifySessionsSoon()
}
