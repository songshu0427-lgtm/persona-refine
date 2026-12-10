package extmgr

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/nwverse/persona/server/internal/approval"
	"github.com/nwverse/persona/server/internal/extwire"
	"github.com/nwverse/persona/server/internal/i18n"
	"github.com/nwverse/persona/server/internal/prompts"
	"github.com/nwverse/persona/server/internal/proto"
)

// The manager's part of persona_settings (docs/assistant/assistant.md "Current structure", Control Persona itself): the settings of what moved here
// from the hub — the inbox's rules, the mail accounts, a source's own triage rules (self_settings_sources.go). The hub lists them with
// its own (extwire.HubSettingsList) and hands an action on one of them here (extwire.HubSettingsTool); the card on
// the phone is the hub's (waitInteraction). The registry is the hub's, moved as it was.

// selfSettings are the manager's settings (mail only with mail set up).
func (h *Manager) selfSettings() []selfSetting {
	out := h.extensionSettings() // extension.<id> (self_settings_extensions.go)
	sort.Slice(out, func(i, j int) bool { return out[i].key < out[j].key })
	return out
}

// settingsList is extwire.HubSettingsList's answer.
func (h *Manager) settingsList() []extwire.Setting {
	out := []extwire.Setting{}
	for _, s := range h.selfSettings() {
		out = append(out, extwire.Setting{Key: s.key, Title: s.title, About: s.about, Value: s.value, Actions: s.actions()})
	}
	return out
}

// selfSetting is one thing Persona may change. A value setting has set; a list has add / remove.
type selfSetting struct {
	key, title, about string
	value             string // what set / add take as value, for the model
	get               func(ctx context.Context) (string, error)
	set               func(ctx context.Context, v json.RawMessage) (*selfChange, error)
	add               func(ctx context.Context, v json.RawMessage) (*selfChange, error)
	remove            func(ctx context.Context, id string) (*selfChange, error)
}

// selfChange is a change waiting for the phone: what the card says, what it asks for, and how it is made.
type selfChange struct {
	summary string
	fields  []proto.Field
	apply   func(ctx context.Context, values map[string]string) (string, error)
}

func (s selfSetting) actions() []string {
	a := []string{"get"}
	if s.set != nil {
		a = append(a, "set")
	}
	if s.add != nil {
		a = append(a, "add")
	}
	if s.remove != nil {
		a = append(a, "remove")
	}
	return a
}

func orNone(s string) string {
	if strings.TrimSpace(s) == "" {
		return "（无）"
	}
	return s
}

// ss is a hub-self_settings text in l.
func ss(l i18n.Lang, name string, args ...i18n.Args) string {
	return i18n.T(l, "hub-self_settings."+name, args...)
}

// clipped is a value as the card shows it, in l.
func clipped(l i18n.Lang, s string) string {
	if strings.TrimSpace(s) == "" {
		return ss(l, "none")
	}
	return clip(oneLine(s), 120)
}

// changeSummary is the card's "change title: before → after" (in Chinese).
func changeSummary(l i18n.Lang, title, before, after string) string {
	return ss(l, "change", i18n.Args{"title": title, "before": clipped(l, before), "after": clipped(l, after)})
}

func (h *Manager) settingText(ctx context.Context, key, fallback string) string {
	if h.store != nil {
		var v string
		if ok, err := h.store.Setting(ctx, key, &v); err == nil && ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return strings.TrimSpace(fallback)
}

func (h *Manager) toolPersonaSettings(ctx context.Context, machineID, sessionID string, args json.RawMessage) (string, error) {
	out, err := h.personaSettings(ctx, machineID, sessionID, args)
	// iPhone control's own setting read or changed while no iPhone is allowed: the rest of its setup (this iPhone's
	// consent, pairing, Developer Mode) happens on the iPhone, in the guided setup (#8199).
	var a struct {
		Key string `json:"key"`
	}
	if err == nil && json.Unmarshal(args, &a) == nil && a.Key == "extension."+iphoneExtensionID && !h.iphoneSomeAllowed() {
		out += "\n" + iphoneSetupHint
	}
	return out, err
}

func (h *Manager) personaSettings(ctx context.Context, machineID, sessionID string, args json.RawMessage) (string, error) {
	var a struct {
		Action string          `json:"action"`
		Key    string          `json:"key"`
		Value  json.RawMessage `json:"value"`
		ID     string          `json:"id"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return "", fmt.Errorf("invalid arguments: %w", err)
	}
	all := h.selfSettings()
	var s *selfSetting
	for i := range all {
		if all[i].key == a.Key {
			s = &all[i]
		}
	}
	if s == nil {
		return "", fmt.Errorf("no setting %q (action list shows them)", a.Key)
	}
	var change *selfChange
	var err error
	switch {
	case a.Action == "get":
		return s.get(ctx)
	case a.Action == "set" && s.set != nil:
		change, err = s.set(ctx, a.Value)
	case a.Action == "add" && s.add != nil:
		change, err = s.add(ctx, a.Value)
	case a.Action == "remove" && s.remove != nil:
		change, err = s.remove(ctx, a.ID)
	default:
		return "", fmt.Errorf("%s does not take %q (it takes %s)", s.key, a.Action, strings.Join(s.actions(), ", "))
	}
	if err != nil {
		return "", err
	}
	if change.apply == nil {
		return change.summary, nil // nothing to change
	}
	shown, _ := json.Marshal(map[string]string{"setting": s.title, "action": a.Action})
	ix := proto.Interaction{ID: "ix_" + randomHex(6), MachineID: machineID, SessionID: sessionID, Kind: proto.IxPermission,
		ToolName: "persona_settings", Summary: change.summary, ToolInput: shown, Fields: change.fields, SessionTitle: "Persona",
		CreatedAt: time.Now().UTC(), ExpiresAt: time.Now().Add(15 * time.Minute).UTC()}
	proposal := change.summary
	outcome, err := h.waitPrepared(ctx, ix, approval.Operation{
		Replacement: machineID + "\x00" + sessionID + "\x00setting\x00" + s.key,
		Denied:      "The user declined the change: nothing changed.",
		Unanswered:  prompts.RenderSettingUnanswered(),
		Apply: func(ctx context.Context, r proto.Resolution) (string, error) {
			// Before clarification the original caller still owns this apply. If it
			// stopped waiting while the answer arrived, preserve the old no-caller/
			// no-change behavior. A clarified apply receives the final owner action's
			// live context from the coordinator instead.
			if err := ctx.Err(); err != nil {
				return "", fmt.Errorf("the change was approved after its caller stopped waiting: nothing changed (%w)", err)
			}
			// Rebuild the operation from the registry and current state. Only the
			// exact visible proposal on the card may execute.
			var current *selfSetting
			for _, candidate := range h.selfSettings() {
				if candidate.key == a.Key {
					candidate := candidate
					current = &candidate
					break
				}
			}
			if current == nil {
				return "", approval.ErrStale
			}
			var fresh *selfChange
			var err error
			switch {
			case a.Action == "set" && current.set != nil:
				fresh, err = current.set(ctx, a.Value)
			case a.Action == "add" && current.add != nil:
				fresh, err = current.add(ctx, a.Value)
			case a.Action == "remove" && current.remove != nil:
				fresh, err = current.remove(ctx, a.ID)
			default:
				return "", approval.ErrStale
			}
			if err != nil {
				return "", err
			}
			if fresh == nil || fresh.apply == nil || fresh.summary != proposal {
				return "", fmt.Errorf("%s changed since the card was shown; nothing saved: get it again (%w)", s.key, approval.ErrStale)
			}
			for _, f := range fresh.fields {
				if !f.Optional && strings.TrimSpace(r.Values[f.Key]) == "" {
					return "", fmt.Errorf("%s was left empty on the phone: nothing changed", f.Label)
				}
			}
			return fresh.apply(ctx, r.Values)
		},
	})
	return outcome.Text, err
}
