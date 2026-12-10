package assistant

import (
	"strings"

	"github.com/nwverse/persona/server/internal/compat"
)

// runtimeSource: a launcher a runtime adds to a machine's list (DSH, Paseo, agy…), not one of the machine's own shell
// or PATH launchers, a provider added in Persona or plain claude.
func runtimeSource(raw string) bool {
	source := compat.Source(raw)
	return source != "" && source != "persona" && source != "builtin" && !machineSource(source)
}

// claudeCodeProvider: provider v, as Model settings lists it, starts Claude Code's CLI.
func claudeCodeProvider(v ModelProvider, stored []storedLauncher) bool {
	if !strings.HasPrefix(v.ID, "launcher.") {
		return false
	}
	for _, l := range stored {
		if v.ID == "launcher."+l.Name {
			if l.Kind == "api" {
				return messagesAPI(l.API)
			}
			return l.AgentType() == "claude"
		}
	}
	return v.Kind == "launcher" && (v.Agent == "" || v.Agent == "claude")
}
