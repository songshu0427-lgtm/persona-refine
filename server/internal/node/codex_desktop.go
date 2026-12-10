package node

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/nwverse/persona/server/internal/proto"
)

// The Codex desktop App keeps a local message bus — <CODEX_HOME>/ipc/ipc.sock, on Windows the named pipe
// \\.\pipe\codex-ipc (codex_desktop_unix.go, codex_desktop_windows.go): its windows ask each other to run a turn in a
// thread one of them owns. Persona joins that bus as one more client, so a message from the phone runs in the App
// window that owns the thread — it shows in the App, and no second writer opens the rollout.
//
// Frames are a 4-byte little-endian length and a JSON object. Every request carries the version the App expects for
// its method; without it no client claims the request and the bus answers "no-client-found".

const codexDesktopTimeout = 60 * time.Second

// codexDesktopLoadWait: how long a thread the App has not loaded (one a thread just created, one not opened since the
// App started) is given to load after the App is asked to open it.
var codexDesktopLoadWait = 30 * time.Second

var codexDesktopVersions = map[string]int{
	"thread-owner-discovery":                 1,
	"thread-follower-start-turn":             2,
	"thread-follower-interrupt-turn":         4,
	"thread-follower-update-thread-settings": 2, // codex_desktop_effort.go
	"thread-follower-read-model-settings":    1,
}

var errCodexDesktopNotLoaded = errors.New("Codex App 没能打开这个对话：在电脑的 Codex App 里打开它一次再发")

type codexDesktopFrame struct {
	Type            string          `json:"type"`
	RequestID       string          `json:"requestId,omitempty"`
	Method          string          `json:"method,omitempty"`
	ResultType      string          `json:"resultType,omitempty"`
	Error           string          `json:"error,omitempty"`
	HandledByClient string          `json:"handledByClientId,omitempty"`
	Result          json.RawMessage `json:"result,omitempty"`
	Params          any             `json:"params,omitempty"`
	Version         int             `json:"version,omitempty"`
	TargetClientID  string          `json:"targetClientId,omitempty"`
	Response        any             `json:"response,omitempty"`
}

type codexDesktop struct{ conn net.Conn }

func dialCodexDesktop(ctx context.Context, home string) (*codexDesktop, error) {
	conn, err := dialCodexDesktopBus(ctx, home)
	if err != nil {
		return nil, err
	}
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	c := &codexDesktop{conn: conn}
	if _, err := c.request("initialize", map[string]any{"clientType": "persona"}, ""); err != nil {
		conn.Close()
		return nil, err
	}
	return c, nil
}

func (c *codexDesktop) close() { c.conn.Close() }

func (c *codexDesktop) write(f codexDesktopFrame) error {
	b, err := json.Marshal(f)
	if err != nil {
		return err
	}
	buf := make([]byte, 4+len(b))
	binary.LittleEndian.PutUint32(buf, uint32(len(b)))
	copy(buf[4:], b)
	_, err = c.conn.Write(buf)
	return err
}

func (c *codexDesktop) read() (codexDesktopFrame, error) {
	var f codexDesktopFrame
	var head [4]byte
	if _, err := io.ReadFull(c.conn, head[:]); err != nil {
		return f, err
	}
	n := binary.LittleEndian.Uint32(head[:])
	if n == 0 || n > 64<<20 {
		return f, fmt.Errorf("codex app ipc: bad frame length %d", n)
	}
	b := make([]byte, n)
	if _, err := io.ReadFull(c.conn, b); err != nil {
		return f, err
	}
	return f, json.Unmarshal(b, &f)
}

// request sends one request and waits for its response; broadcasts are skipped, and the bus asking whether Persona
// handles someone else's request is told no at once (it would otherwise wait out its timeout for every request).
func (c *codexDesktop) request(method string, params any, target string) (codexDesktopFrame, error) {
	id := newUUID()
	if err := c.write(codexDesktopFrame{Type: "request", RequestID: id, Method: method, Params: params, Version: codexDesktopVersions[method], TargetClientID: target}); err != nil {
		return codexDesktopFrame{}, err
	}
	for {
		f, err := c.read()
		if err != nil {
			return f, err
		}
		switch f.Type {
		case "client-discovery-request":
			if err := c.write(codexDesktopFrame{Type: "client-discovery-response", RequestID: f.RequestID, Response: map[string]any{"canHandle": false}}); err != nil {
				return f, err
			}
		case "response":
			if f.RequestID != id {
				continue
			}
			if f.ResultType != "success" {
				return f, fmt.Errorf("codex app ipc %s: %s", method, f.Error)
			}
			return f, nil
		}
	}
}

// sendCodexDesktop runs a turn in a thread the Codex App has loaded.
func (n *Node) sendCodexDesktop(ctx context.Context, src codexSource, text string, images []proto.Image) error {
	if !codexDesktopAvailable(src.home) {
		return refusal("codex_read_only", "连不上电脑上的 Codex App", nil)
	}
	paths, err := n.saveImages(images)
	if err != nil {
		return refusal("bad_image", err.Error(), nil)
	}
	clientID, _ := ctx.Value(sendTraceKey{}).(string)
	if clientID == "" {
		clientID = newUUID()
		ctx = context.WithValue(ctx, sendTraceKey{}, clientID)
	}
	// Serialize both native-queue and legacy-bus delivery per thread (codex_desktop_queue.go), and while the App runs a
	// turn on the legacy bus hold the message until the turn ends so it is never steered into the running turn.
	return n.sendOrHoldCodexDesktop(ctx, src, codexDesktopMessage{text: text, paths: paths, clientID: clientID})
}

// startCodexDesktopTurn asks the window owning src's thread to run a turn with input, as the App's own composer does.
func (n *Node) startCodexDesktopTurn(ctx context.Context, src codexSource, input []map[string]any) error {
	ctx, cancel := context.WithTimeout(ctx, codexDesktopTimeout)
	defer cancel()
	c, err := dialCodexDesktop(ctx, src.home)
	if err != nil {
		// The App may have restarted between the routing decision and delivery of a held message.
		if missingCodexDesktopBus(err) {
			if cli := codexDesktopQueueCLI(src.home); cli != "" {
				_, qerr := n.enqueueCodexDesktop(ctx, cli, src, input, false, true)
				return qerr
			}
		}
		return refusal("codex_read_only", "连不上电脑上的 Codex App："+err.Error(), nil)
	}
	defer c.close()
	owner, err := c.loadedOwner(ctx, src.thread)
	if err != nil {
		return err
	}
	clientID, _ := ctx.Value(sendTraceKey{}).(string)
	if clientID == "" {
		clientID = newUUID()
	}
	turn := map[string]any{
		"conversationId": src.thread,
		"turnStart": map[string]any{
			"request": map[string]any{
				"threadId":            src.thread,
				"clientUserMessageId": clientID,
				"turnTrigger":         "composer",
				"input":               input,
			},
			"context": map[string]any{
				"inheritThreadSettings":         true,
				"useAppServerPermissionDefault": true,
			},
		},
	}
	if dispatch, ok := ctx.Value(codexDesktopDispatchKey{}).(func()); ok {
		dispatch()
	}
	if _, err := c.request("thread-follower-start-turn", turn, owner.HandledByClient); err != nil {
		// The owner took the request: whether the turn started is not known.
		return uncertain(err)
	}
	n.notifyCodex()
	return nil
}

// interruptCodexDesktop stops the turn running in a thread the Codex App owns, as the App's own stop button does
// (thread-follower-interrupt-turn, mode "user-stop": the turn and the subagents it started). A thread no App window has
// loaded runs no turn there, and it is not opened to be stopped.
func (n *Node) interruptCodexDesktop(ctx context.Context, src codexSource) error {
	ctx, cancel := context.WithTimeout(ctx, codexDesktopTimeout)
	defer cancel()
	c, err := dialCodexDesktop(ctx, src.home)
	if err != nil {
		return refusal("codex_read_only", "连不上电脑上的 Codex App："+err.Error(), nil)
	}
	defer c.close()
	owner, err := c.owner(src.thread)
	if err != nil {
		return refusal("codex_read_only", "没有可停止的已观察轮次", nil)
	}
	stop := map[string]any{"conversationId": src.thread, "mode": "user-stop"}
	if _, err := c.request("thread-follower-interrupt-turn", stop, owner.HandledByClient); err != nil {
		return err
	}
	n.notifyCodex()
	return nil
}

// The Codex App's threads are listed like its sidebar: grouped by its projects, newest first, and those of the last
// few days with a state like herdr's — working while a turn runs; after it, done ("Unread") while the App's sidebar
// still marks the thread unread, idle once it was looked at in the App (or, as for any agent, in Persona).
// A process holding the rollout open only ever said "unknown", which the phone folds away with the quiet ones.
const codexDesktopRecent = 72 * time.Hour

// codexAppState is what the App keeps in <CODEX_HOME>/.codex-global-state.sqlite (and legacy
// .codex-global-state.json) about its sidebar: the unread threads, its projects and which thread belongs to which.
// Read again when any backing file (including SQLite WAL) changes.
type codexAppState struct {
	unread          map[string]bool
	hasReadReceipts bool
	projectless     map[string]bool
	assigned    map[string]string // thread → project id
	projects    map[string]codexAppProject
	sidebar     []string // the threads of both lists that are valid ids, sorted: what codexAppThreads looks up

	order []string // the App's projects in its sidebar's order (project-order)

	namesOnce sync.Once
	names     map[string]string // a project's folder (real path) → the App's name for it; see folderName
	places    map[string]int    // a project's folder (real path) → its place in order, from 1; see folderPlace
}

type codexAppProject struct {
	Name      string   `json:"name"`
	RootPaths []string `json:"rootPaths"`
}

type codexAppStateCache struct {
	stateStamp string // .codex-global-state.json + .codex-global-state.sqlite (+ -wal)
	dbStamp    string // the state database's stamp when its projects were merged (readCodexAppProjects, #6388)
	state      *codexAppState
}

type codexGlobalStateRaw struct {
	ReadState struct {
		UnreadByIdentity map[string]map[string][]string `json:"unreadByIdentity"`
	} `json:"electron-thread-read-state-v1"`
	Projectless []string `json:"projectless-thread-ids"`
	Assignments map[string]struct {
		ProjectID string `json:"projectId"`
	} `json:"thread-project-assignments"`
	Projects map[string]codexAppProject `json:"local-projects"`
	Order    []string                   `json:"project-order"`
}

var codexAppStates sync.Map // home → codexAppStateCache

func loadCodexAppState(home string) *codexAppState {
	jsonPath := filepath.Join(home, ".codex-global-state.json")
	sqlitePath := filepath.Join(home, ".codex-global-state.sqlite")
	jsonStamp := fileStamp(jsonPath)
	sqliteStamp := fileStamp(sqlitePath)
	if jsonStamp == "-;" && sqliteStamp == "-;" {
		return nil
	}
	stateStamp := jsonStamp + sqliteStamp + fileStamp(sqlitePath+"-wal")
	db := codexAppDBPath(home)
	dbStamp := ""
	if db != "" {
		dbStamp = fileStamp(db) + fileStamp(db+"-wal")
	}
	var cached *codexAppState
	if v, ok := codexAppStates.Load(home); ok {
		c := v.(codexAppStateCache)
		if c.stateStamp == stateStamp && c.dbStamp == dbStamp {
			return c.state
		}
		cached = c.state
	}
	var raw codexGlobalStateRaw
	haveJSON := false
	if jsonStamp != "-;" {
		if b, err := os.ReadFile(jsonPath); err == nil && json.Unmarshal(b, &raw) == nil {
			haveJSON = true
		}
	}
	haveSQLite := false
	sqliteErr := false
	if sqliteStamp != "-;" {
		ok, err := readCodexGlobalStateSQLite(sqlitePath, &raw)
		if err != nil {
			sqliteErr = true
		} else {
			haveSQLite = ok
		}
	}
	if !haveJSON && !haveSQLite {
		return cached
	}
	s := &codexAppState{unread: map[string]bool{}, projectless: map[string]bool{}, assigned: map[string]string{}, projects: raw.Projects, order: raw.Order}
	for _, hosts := range raw.ReadState.UnreadByIdentity {
		for host, ids := range hosts {
			if len(host) < 6 || host[:6] != "local:" {
				continue
			}
			for _, id := range ids {
				s.unread[id] = true
			}
		}
	}
	// Newer Codex App builds persist live per-thread read receipts in state_<n>.sqlite's thread_read_receipts
	// table instead of updating electron-thread-read-state-v1; prefer it whenever present.
	if db != "" {
		if dbUnread, ok, err := readCodexAppReadReceipts(db); ok {
			s.unread = dbUnread
			s.hasReadReceipts = true
		} else if err != nil && cached != nil && cached.hasReadReceipts {
			s.unread = cached.unread
			s.hasReadReceipts = true
			sqliteErr = true
		}
	}
	for _, id := range raw.Projectless {
		s.projectless[id] = true
	}
	for id, a := range raw.Assignments {
		s.assigned[id] = a.ProjectID
	}
	add := func(id string) {
		if validID(id) && len(s.sidebar) < codexAppSidebarMax {
			s.sidebar = append(s.sidebar, id)
		}
	}
	for id := range s.projectless {
		add(id)
	}
	for id := range s.assigned {
		add(id)
	}
	// The migrated App keeps its projects in the state database, not in local-projects (#6388): merge them, with the
	// global state's own projects winning an id both have.
	for id, p := range readCodexAppProjects(home) {
		if s.projects == nil {
			s.projects = map[string]codexAppProject{}
		}
		if _, ok := s.projects[id]; !ok {
			s.projects[id] = p
		}
	}
	slices.Sort(s.sidebar)
	s.sidebar = slices.Compact(s.sidebar)
	// Avoid caching stale legacy JSON under the new stamp if SQLite transiently failed to read.
	if !sqliteErr {
		codexAppStates.Store(home, codexAppStateCache{stateStamp: stateStamp, dbStamp: dbStamp, state: s})
	}
	return s
}

// readCodexGlobalStateSQLite overlays global sidebar settings migrated into <CODEX_HOME>/.codex-global-state.sqlite
// onto raw. Each present key replaces the corresponding legacy JSON field wholesale so frozen legacy unread IDs do not
// shadow live SQLite read state.
func readCodexGlobalStateSQLite(db string, raw *codexGlobalStateRaw) (bool, error) {
	var rows []struct {
		Key   string `json:"key"`
		Value string `json:"value"`
	}
	const q = `SELECT key, value FROM settings WHERE scope = 'global' AND key IN (` +
		`'electron-thread-read-state-v1', 'projectless-thread-ids', 'thread-project-assignments', 'local-projects', 'project-order')`
	if err := querySQLite(context.Background(), db, q, &rows); err != nil {
		return false, err
	}
	if len(rows) == 0 {
		return false, nil
	}
	applied := false
	for _, r := range rows {
		val := []byte(r.Value)
		switch r.Key {
		case "electron-thread-read-state-v1":
			var rs struct {
				UnreadByIdentity map[string]map[string][]string `json:"unreadByIdentity"`
			}
			if json.Unmarshal(val, &rs) == nil {
				raw.ReadState = rs
				applied = true
			}
		case "projectless-thread-ids":
			var ids []string
			if json.Unmarshal(val, &ids) == nil {
				raw.Projectless = ids
				applied = true
			}
		case "thread-project-assignments":
			var assigned map[string]struct {
				ProjectID string `json:"projectId"`
			}
			if json.Unmarshal(val, &assigned) == nil {
				raw.Assignments = assigned
				applied = true
			}
		case "local-projects":
			var projects map[string]codexAppProject
			if json.Unmarshal(val, &projects) == nil {
				raw.Projects = projects
				applied = true
			}
		case "project-order":
			var order []string
			if json.Unmarshal(val, &order) == nil {
				raw.Order = order
				applied = true
			}
		}
	}
	return applied, nil
}

// project: the App project a thread is listed under — the one it was put in, else the one whose root holds its cwd.
func (a *codexAppState) project(thread, cwd string) (id, name string) {
	if a == nil {
		return "", ""
	}
	if pid := a.assigned[thread]; pid != "" {
		if p, ok := a.projects[pid]; ok && p.Name != "" {
			return pid, p.Name
		}
	}
	best := ""
	for pid, p := range a.projects {
		for _, root := range p.RootPaths {
			root = filepath.Clean(root)
			if pathWithin(cwd, root) && len(root) > len(best) {
				best, id, name = root, pid, p.Name
			}
		}
	}
	return id, name
}

// pathWithin: dir is root or under it (both clean). Windows paths do not tell case apart (the App and a rollout may
// spell a drive or a folder differently), and a drive's root ends in its separator already.
func pathWithin(dir, root string) bool {
	if runtime.GOOS == "windows" {
		dir, root = strings.ToLower(filepath.Clean(dir)), strings.TrimSuffix(strings.ToLower(root), `\`)
	}
	return dir == root || strings.HasPrefix(dir, root+string(filepath.Separator))
}

// folderName: the App's name for the project whose folder is root (a real path, as codexProjectRoot gives a
// repository's root); "" when no project of the App has that folder. The App's sidebar shows a project by the name it
// keeps, which need not be the folder's: a project the user renamed, a ChatGPT project the App keeps in
// <CODEX_HOME>/.chatgpt-projects/g-p-<id>. A folder has one name whichever chat asks: of two projects with the same
// folder, the name that sorts first.
func (a *codexAppState) folderName(root string) string {
	if a == nil || root == "" {
		return ""
	}
	a.folders()
	return a.names[folderKey(root)]
}

// folderPlace: where the App's sidebar lists the project whose folder is root (as for folderName), from 1 down its
// project-order; 0 when no project with that folder is in the order (the order lists the projects the App's own
// sidebar shows; a ChatGPT project is not among them). Of two projects with the same folder, the first in the order.
func (a *codexAppState) folderPlace(root string) int {
	if a == nil || root == "" {
		return 0
	}
	a.folders()
	return a.places[folderKey(root)]
}

// folders reads the projects' folders once: real paths, as codexProjectRoot gives a repository's root.
func (a *codexAppState) folders() {
	a.namesOnce.Do(func() {
		a.names, a.places = map[string]string{}, map[string]int{}
		place := map[string]int{}
		for i, id := range a.order {
			if _, ok := place[id]; !ok {
				place[id] = i + 1
			}
		}
		for id, p := range a.projects {
			name := strings.TrimSpace(p.Name)
			for _, r := range p.RootPaths {
				if !filepath.IsAbs(r) {
					continue
				}
				k := folderKey(realPath(filepath.Clean(r)))
				if old, ok := a.names[k]; name != "" && (!ok || name < old) {
					a.names[k] = name
				}
				if i := place[id]; i > 0 && (a.places[k] == 0 || i < a.places[k]) {
					a.places[k] = i
				}
			}
		}
	})
}

// folderKey: Windows paths do not tell case apart (see pathWithin).
func folderKey(p string) string {
	if runtime.GOOS == "windows" {
		return strings.ToLower(p)
	}
	return p
}

// inNoProject: the App keeps chat thread in no project (its sidebar's chats outside every project).
func (a *codexAppState) inNoProject(thread string) bool { return a != nil && a.projectless[thread] }

// listed: the thread is one of the App's sidebar chats (put in a project, or a chat without one). Other tools that
// run the App's own codex binary write "Codex Desktop" rollouts too; the App does not list those.
func (a *codexAppState) listed(thread string) bool {
	return a != nil && (a.assigned[thread] != "" || a.projectless[thread])
}

// placeCodexDesktop puts an App thread in its sidebar project — a subagent in its parent's (`group`) — and, for recent
// ones, gives it its state. A subagent's finished turn is not something to read on its own: it is idle.
func (n *Node) placeCodexDesktop(s *proto.Session, src codexSource, group string, subagent bool) {
	n.placeCodexDesktopIn(s, src, group, subagent, nil)
}

// placeCodexDesktopIn is placeCodexDesktop with the App's state looked up once per home in a list pass (codexListPass).
func (n *Node) placeCodexDesktopIn(s *proto.Session, src codexSource, group string, subagent bool, pass *codexListPass) {
	app := pass.appState(src.home)
	s.SpaceKind = "codex_app"
	if pid, name := app.project(group, s.Cwd); pid != "" && name != "" && (app == nil || !app.projectless[group]) {
		s.SpaceID, s.SpaceName = "codex-app:"+pid, name
	} else {
		s.SpaceID, s.SpaceName = "codex-app:chats", "Codex 对话"
	}
	if src.path == "" || s.UpdatedAt.IsZero() || time.Since(s.UpdatedAt) >= codexDesktopRecent {
		return
	}
	s.Status = n.codexDesktopTurn(src.path)
	if s.Status == proto.StatusDone && (subagent || app == nil || !app.unread[src.thread]) {
		s.Status = proto.StatusIdle // looked at in the App
	}
	if s.Status == proto.StatusWorking && !subagent && s.Capabilities != nil && s.Capabilities.Send {
		// Stopped from the phone as with the App's stop button (interruptCodexDesktop); a subagent stops with its chat.
		s.Capabilities.Interrupt = true
	}
}

// slotCodexDesktop numbers each project's threads newest first (thread ids are time-ordered), as the App lists them.
func slotCodexDesktop(list []proto.Session) {
	next := map[string]int{}
	for i := len(list) - 1; i >= 0; i-- { // list is sorted by session id, oldest first
		s := &list[i]
		if s.SpaceKind != "codex_app" {
			continue
		}
		s.SlotIndex = int32(next[s.SpaceID])
		next[s.SpaceID]++
	}
}

type codexTurnMark struct {
	size        int64
	scanned     int64 // end of the last complete JSONL record; retry a partially written record on growth
	status      string
	interrupted bool // last turn ended in turn_aborted (Codex Desktop pauses its serverQueue auto-drain)
}

// codexDesktopTurn: working while the rollout's last turn has started and not ended, done after; read from the tail
// in backward chunks (or incrementally from the last mark) so turns writing >256 KiB of tool output stay working.
func (n *Node) codexDesktopTurn(path string) string {
	st, err := os.Stat(path)
	if err != nil {
		return proto.StatusUnknown
	}
	var floor int64
	fallback := proto.StatusDone
	fallbackInterrupted := false
	if v, ok := codexTurnMarks.Load(path); ok {
		mark := v.(codexTurnMark)
		if mark.size == st.Size() {
			return mark.status
		}
		if mark.size > 0 && mark.size < st.Size() {
			floor = mark.scanned
			fallback = mark.status
			fallbackInterrupted = mark.interrupted
		}
	}
	f, err := os.Open(path)
	if err != nil {
		return proto.StatusUnknown
	}
	defer f.Close()
	var (
		status      string
		interrupted bool
		scanned     int64
	)
	if strings.HasSuffix(path, ".zst") {
		status, interrupted, err = codexTurnStatusFromZst(f)
		scanned = st.Size()
	} else {
		status, interrupted, scanned, err = codexTurnStatusFromTail(f, st.Size(), floor, fallback, fallbackInterrupted)
	}
	if err != nil {
		return proto.StatusUnknown // do not cache a failed read as a completed turn
	}
	codexTurnMarks.Store(path, codexTurnMark{size: st.Size(), scanned: scanned, status: status, interrupted: interrupted})
	return status
}

const codexDesktopTurnLineMax = 1 << 20

var codexDesktopTurnZstMax int64 = 64 << 20

func codexTurnStatusFromZst(f *os.File) (string, bool, error) {
	reader, closeReader, err := codexRolloutReader(f)
	if err != nil {
		return "", false, err
	}
	defer closeReader()
	br := bufio.NewReaderSize(io.LimitReader(reader, codexDesktopTurnZstMax+1), 64<<10)
	status := proto.StatusDone
	interrupted := false
	var total int64
	var buf []byte
	for {
		line, n, skipped, eof, rerr := readBoundedTurnLine(br, codexDesktopTurnLineMax, &buf)
		total += n
		if total > codexDesktopTurnZstMax {
			return proto.StatusUnknown, false, nil
		}
		if !skipped && len(line) > 0 && bytes.Contains(line, []byte(`"event_msg"`)) {
			var e struct {
				Type    string `json:"type"`
				Payload struct {
					Type string `json:"type"`
				} `json:"payload"`
			}
			if json.Unmarshal(line, &e) == nil && e.Type == "event_msg" {
				switch e.Payload.Type {
				case "task_started":
					status, interrupted = proto.StatusWorking, false
				case "task_complete":
					status, interrupted = proto.StatusDone, false
				case "turn_aborted":
					status, interrupted = proto.StatusDone, true
				}
			}
		}
		if rerr != nil {
			return "", false, rerr
		}
		if eof {
			return status, interrupted, nil
		}
	}
}

func readBoundedTurnLine(r *bufio.Reader, maxLen int, buf *[]byte) (line []byte, n int64, skipped, eof bool, err error) {
	var multi bool
	for {
		frag, rerr := r.ReadSlice('\n')
		n += int64(len(frag))
		switch {
		case skipped:
		case rerr == nil && !multi:
			if len(frag) > maxLen {
				return nil, n, true, false, nil
			}
			return frag, n, false, false, nil
		case errors.Is(rerr, io.EOF) && !multi:
			if len(frag) > maxLen {
				return nil, n, true, true, nil
			}
			return frag, n, false, true, nil
		default:
			if !multi {
				*buf = (*buf)[:0]
				multi = true
			}
			if len(*buf)+len(frag) > maxLen {
				*buf = (*buf)[:0]
				skipped = true
			} else {
				*buf = append(*buf, frag...)
			}
		}
		if rerr == nil {
			if skipped {
				return nil, n, true, false, nil
			}
			return *buf, n, false, false, nil
		}
		if errors.Is(rerr, bufio.ErrBufferFull) {
			continue
		}
		if errors.Is(rerr, io.EOF) {
			if skipped {
				return nil, n, true, true, nil
			}
			return *buf, n, false, true, nil
		}
		return nil, n, skipped, false, rerr
	}
}

func codexTurnStatusFromTail(f *os.File, size, floor int64, fallback string, fallbackInterrupted bool) (string, bool, int64, error) {
	const chunk = 256 << 10
	var carry []byte
	scanned := floor
	complete := false
	for end := size; end > floor; {
		off := max(end-chunk, floor)
		n := int(end - off)
		buf := make([]byte, n+len(carry))
		if _, err := f.ReadAt(buf[:n], off); err != nil {
			return "", false, floor, err
		}
		copy(buf[n:], carry)
		// A writer may be halfway through a record. Keep the prior state until its newline arrives.
		if !complete {
			nl := bytes.LastIndexByte(buf, '\n')
			if nl < 0 {
				end = off
				continue
			}
			scanned = off + int64(nl) + 1
			buf = buf[:nl+1]
			complete = true
		}
		scan := buf
		if off > floor {
			nl := bytes.IndexByte(buf, '\n')
			if nl < 0 {
				carry = buf
				end = off
				continue
			}
			carry = buf[:nl]
			scan = buf[nl+1:]
		}
		var found string
		var interrupted bool
		for _, line := range bytes.Split(scan, []byte("\n")) {
			if !bytes.Contains(line, []byte(`"event_msg"`)) {
				continue
			}
			var e struct {
				Type    string `json:"type"`
				Payload struct {
					Type string `json:"type"`
				} `json:"payload"`
			}
			if json.Unmarshal(line, &e) != nil || e.Type != "event_msg" {
				continue
			}
			switch e.Payload.Type {
			case "task_started":
				found, interrupted = proto.StatusWorking, false
			case "task_complete":
				found, interrupted = proto.StatusDone, false
			case "turn_aborted":
				found, interrupted = proto.StatusDone, true
			}
		}
		if found != "" {
			return found, interrupted, scanned, nil
		}
		end = off
	}
	return fallback, fallbackInterrupted, scanned, nil
}

var codexTurnMarks sync.Map

// codexOrigin is where a rollout's thread came from, from its first line (session_meta): the Codex App writes
// originator "Codex Desktop" or "codex_work_desktop" (source "vscode" for its chats, "exec" for its background runs, a thread_spawn object for
// subagents), the Codex CLI "codex-tui" / "cli", `codex exec` and the SDKs over it "codex_exec" / "codex_sdk_*" with
// source "exec" (their subagents keep the originator). Only the App's threads go through its IPC bus.
type codexOrigin struct {
	desktop  bool
	userChat bool // a desktop UI thread explicitly classified as user-created
	source   string
	// persona: a chat Persona started in the App (originator codexAppClient, codexapp_new.go), which the App lists
	// without a record in its state; desktop too, so its subagents are the App's as well.
	persona bool
	cli     bool
	// exec: a one-shot run a program started (`codex exec`, an SDK, the App's background runs) or a subagent of one:
	// nobody's conversation, not listed in Agents (programRun).
	exec bool
	sub  bool
	// guardian: an approval review, a subagent of source {"subagent": {"other": "guardian"}} that Codex runs on a tool
	// call before the call runs. Its rollout holds only the review's request and assessment: not listed (#5486).
	guardian bool
	root     string // session_id identifies the shared root on newer Codex versions
	parent   string // the thread that spawned this subagent
	nickname string // subagent nickname (e.g. "Newton") when Codex assigns one
	// started holds when the thread began, the session_meta line's time (Session.StartedAt), made once for every row
	// of the thread: a hierarchy is never written once set, so the rows share it. Nil when the line has no time.
	started *proto.SessionHierarchy
}

type codexOriginEntry struct {
	origin   codexOrigin
	valid    bool
	negSize  int64
	negMtime time.Time
}

var codexOrigins sync.Map // path → codexOriginEntry (the first line never changes once valid)

func readCodexOrigin(path string) codexOrigin {
	if v, ok := codexOrigins.Load(path); ok {
		e := v.(codexOriginEntry)
		if e.valid {
			return e.origin
		}
		if st, err := os.Stat(path); err == nil && st.Size() == e.negSize && st.ModTime().Equal(e.negMtime) {
			return codexOrigin{}
		}
	}
	st, err := os.Stat(path)
	if err != nil {
		return codexOrigin{}
	}
	storeNeg := func() codexOrigin {
		codexOrigins.Store(path, codexOriginEntry{negSize: st.Size(), negMtime: st.ModTime()})
		return codexOrigin{}
	}
	f, err := os.Open(path)
	if err != nil {
		return codexOrigin{}
	}
	defer f.Close()
	reader, closeReader, err := codexRolloutReader(f)
	if err != nil {
		return storeNeg()
	}
	defer closeReader()
	line, err := bufio.NewReaderSize(io.LimitReader(reader, 8<<20), 64<<10).ReadBytes('\n')
	if err != nil && len(line) == 0 {
		return storeNeg()
	}
	var m struct {
		Timestamp string `json:"timestamp"`
		Type      string `json:"type"`
		Payload   struct {
			Originator    string          `json:"originator"`
			Parent        string          `json:"parent_thread_id"`
			SessionID     string          `json:"session_id"`
			ThreadSource  string          `json:"thread_source"`
			AgentNickname string          `json:"agent_nickname"`
			Source        json.RawMessage `json:"source"`
		} `json:"payload"`
	}
	if json.Unmarshal(line, &m) != nil || m.Type != "session_meta" {
		return storeNeg() // unchanged invalid/empty file won't be reopened every second; growing files re-read
	}
	o := codexOrigin{desktop: m.Payload.Originator == "Codex Desktop" || m.Payload.Originator == "codex_work_desktop" || m.Payload.Originator == codexAppClient,
		persona: m.Payload.Originator == codexAppClient, cli: m.Payload.Originator == "codex-tui" || m.Payload.Originator == "codex_cli_rs"}
	if at, err := time.Parse(time.RFC3339Nano, m.Timestamp); err == nil && !at.IsZero() {
		o.started = &proto.SessionHierarchy{StartedAt: at.UTC()}
	}
	var source string
	if json.Unmarshal(m.Payload.Source, &source) != nil {
		source = "" // an object: a subagent
	}
	o.source = source
	o.exec = source == "exec" || m.Payload.Originator == "codex_exec" || strings.HasPrefix(m.Payload.Originator, "codex_sdk")
	o.userChat = o.desktop && source == "vscode" && m.Payload.ThreadSource == "user"
	var spawned, spawnedNick string
	spawned, spawnedNick, o.guardian, o.sub = codexSourceObject(m.Payload.Source)
	o.parent = firstNonEmpty(m.Payload.Parent, spawned)
	o.nickname = firstNonEmpty(strings.TrimSpace(m.Payload.AgentNickname), strings.TrimSpace(spawnedNick))
	o.sub = o.sub || o.parent != "" || source == "subagent" || m.Payload.ThreadSource == "subagent"
	if o.sub {
		o.root = m.Payload.SessionID
	}
	codexOrigins.Store(path, codexOriginEntry{origin: o, valid: true})
	return o
}

// codexSourceObject reads a thread's source when it is an object, a subagent's ({"subagent": …}): the thread that
// spawned it (thread_spawn's parent_thread_id), or an approval review ({"other": "guardian"}). A rollout's session_meta
// and the App's database row hold the same object.
func codexSourceObject(raw json.RawMessage) (parent, nickname string, guardian, sub bool) {
	var spawn struct {
		Subagent struct {
			ThreadSpawn struct {
				Parent        string `json:"parent_thread_id"`
				AgentNickname string `json:"agent_nickname"`
			} `json:"thread_spawn"`
			Other string `json:"other"`
		} `json:"subagent"`
	}
	if json.Unmarshal(raw, &spawn) == nil {
		parent, nickname, guardian = spawn.Subagent.ThreadSpawn.Parent, strings.TrimSpace(spawn.Subagent.ThreadSpawn.AgentNickname), spawn.Subagent.Other == "guardian"
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) == nil {
		_, sub = fields["subagent"]
	}
	return parent, nickname, guardian, sub || parent != ""
}

// codexThreadOrigin is where src's thread came from: its rollout's first line, or, once the App moved the rollout into
// its database and deleted it, the database row (codexAppThread.origin, #8191). Without either it says nothing.
func codexThreadOrigin(src codexSource) codexOrigin {
	if t, ok := codexAppThreadOf(src); ok {
		return t.origin()
	}
	return readCodexOrigin(src.path)
}

// codexDesktopChat: a chat of the Codex App running on this machine (not a CLI thread, not a subagent of one).
func codexDesktopChat(src codexSource) bool { return codexDesktopChatIn(src, nil) }

// codexDesktopChatIn is codexDesktopChat with the App's presence looked up once per home in a list pass (codexListPass).
func codexDesktopChatIn(src codexSource, pass *codexListPass) bool {
	if !pass.desktopAvailable(src.home) {
		return false
	}
	if src.path == "" { // its rollout is gone: one the App's sidebar lists and its database has (codex_appdb.go), not a subagent
		t, ok := codexAppThreadOf(src)
		return ok && !t.origin().sub
	}
	o := readCodexOrigin(src.path)
	if !o.desktop || o.sub || o.exec || o.parent != "" {
		return false
	}
	if o.persona || o.userChat || pass.appState(src.home).listed(src.thread) {
		return true
	}
	// An unarchived older/forked Codex Desktop thread in state_<n>.sqlite can have a rollout
	// without thread_source and without legacy sidebar entries; corroborate with state DB (#19543).
	if o.source == "vscode" {
		t, ok := codexAppThreads(src.home)[src.thread]
		return ok && !t.origin().sub && !t.origin().exec && strings.TrimSpace(t.Source) == "vscode" &&
			(t.Originator == "" || t.Originator == "Codex Desktop" || t.Originator == "codex_work_desktop")
	}
	return false
}

// loadedOwner is the App window that owns the thread, the App asked to open it when none does: it loads a thread it is
// asked to open (codex://threads/<id>, in front — opened in the background it does not), then its window owns it. An
// opener that cannot ask (no codex:// handler) skips the wait. Refused (codex_desktop_not_loaded) when no window does.
func (c *codexDesktop) loadedOwner(ctx context.Context, thread string) (codexDesktopFrame, error) {
	owner, err := c.owner(thread)
	if err != nil && openCodexThread(thread) == nil {
		deadline := time.Now().Add(codexDesktopLoadWait)
		for err != nil && time.Now().Before(deadline) && ctx.Err() == nil {
			time.Sleep(time.Second)
			owner, err = c.owner(thread)
		}
	}
	if err != nil {
		return owner, refusal("codex_desktop_not_loaded", errCodexDesktopNotLoaded.Error(), nil)
	}
	return owner, nil
}

// owner: the App window that owns the thread.
func (c *codexDesktop) owner(thread string) (codexDesktopFrame, error) {
	f, err := c.request("thread-owner-discovery", map[string]any{"hostId": "local", "conversationId": thread}, "")
	if err == nil && f.HandledByClient == "" {
		err = errCodexDesktopNotLoaded
	}
	return f, err
}
