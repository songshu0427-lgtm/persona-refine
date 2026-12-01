//go:build !windows

package node

import (
	"context"
	"net"
	"os"
	"os/exec"
	"path/filepath"
)

// The Codex App's bus on macOS: a socket in its Codex home (codex_desktop.go).

func codexDesktopSocket(home string) string { return filepath.Join(home, "ipc", "ipc.sock") }

// codexDesktopBusAvailable: the App's legacy follower IPC bus socket is present for that Codex home.
func codexDesktopBusAvailable(home string) bool {
	if home == "" {
		return false
	}
	st, err := os.Stat(codexDesktopSocket(home))
	return err == nil && st.Mode()&os.ModeSocket != 0
}

// codexDesktopAvailable: the App can accept sends on this machine for that Codex home (via its
// legacy follower IPC bus or macOS native thread queue CLI).
func codexDesktopAvailable(home string) bool {
	return codexDesktopBusAvailable(home) || codexDesktopQueueCLI(home) != ""
}

func dialCodexDesktopBus(ctx context.Context, home string) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(ctx, "unix", codexDesktopSocket(home))
}

// openCodexThread asks the App to open a thread (it comes to the front, showing it). A variable for tests.
var openCodexThread = func(thread string) error {
	return exec.Command("open", "codex://threads/"+thread).Run()
}
