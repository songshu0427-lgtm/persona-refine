package assistant

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/nwverse/persona/server/internal/ai"
	"github.com/nwverse/persona/server/internal/apierr"
	"github.com/nwverse/persona/server/internal/assistantwire"
	"github.com/nwverse/persona/server/internal/i18n"
)

// modelPurpose is purpose id as Settings › Model configuration shows it: what it is set to, what it runs on, and how that stands.
func (s *Service) modelPurpose(ctx context.Context, id string, providers []ModelProvider) (ModelPurpose, error) {
	p, err := s.modelPurposeDef(ctx, id)
	if err != nil {
		return p, err
	}
	p.Launch = p.launch()
	recordID := modelRecordID(p)
	r, err := s.modelRecord(ctx, recordID)
	if err != nil {
		return p, err
	}
	p.Override, p.Revision = r.Binding, r.Revision
	readOnly := recordID != id
	if readOnly {
		p.Override = ModelBinding{}
	}
	p.Effective, err = s.resolveModel(ctx, id)
	if err != nil {
		return p, err
	}
	base, from, err := s.modelBaseline(ctx, p)
	if err != nil {
		return p, err
	}
	p.InheritedFrom = inheritedLabel(s.requestCtxLang(ctx), p, base, from, providers)
	if isExtensionPurpose(p.ID) && !readOnly {
		p.Candidates = s.purposeCandidates(ctx, p.ID, r.Candidates, p.Effective)
	}
	if p.Kind == "api" {
		p.MachineID = s.settings(ctx).MachineID // where a launcher picked for it runs (models_run.go)
	}
	stored := s.storedLaunchers(ctx)
	p.Fields = []string{"provider", "model"}
	p.ProviderIDs = []string{}
	for _, v := range providers {
		if s.modelProviderCompatible(p, v, stored) {
			p.ProviderIDs = append(p.ProviderIDs, v.ID)
		}
		if v.ID == p.Effective.Provider {
			if p.Effective.Model == "" {
				p.Effective.Model = v.Model
			}
			if p.Kind == "api" && (v.API == "responses" || v.API == "messages" || v.API == "chat" || v.API == "") {
				p.Fields = append(p.Fields, "effort")
			}
		}
	}
	if p.Kind == "launcher" {
		p.Fields = append(p.Fields, "effort")
	}
	if len(p.ConfigDirs) > 0 {
		p.Fields = append(p.Fields, "config_dir")
	}
	l := s.requestCtxLang(ctx)
	p.Status = modelUnverified
	if scope := s.purposeScopeStatus(ctx, l, p.Effective.Provider, p.MachineID); p.Kind == "launcher" && scope != "" {
		p.Status = scope // the provider is out of the main chat's computer's scope: why it does not run there
	} else if !slices.Contains(p.ProviderIDs, p.Effective.Provider) {
		p.Status = mc(l, "status_provider_incompatible")
		if p.Kind == "api" && strings.HasPrefix(p.Effective.Provider, "legacy.") && s.legacyModelConfig(ctx, p.Effective.Provider).BaseURL == "" {
			p.Status = mc(l, s.noAPIStatus(ctx))
		}
	} else if p.Kind == "api" {
		config, e := s.apiConfig(ctx, p.Effective)
		switch {
		case config.RunLauncher != "": // the launcher's own model when none is chosen
			if e != nil {
				p.Status = i18n.Localize(e, l) // no main chat computer
			} else if d, ok := s.device(ctx, config.ViaMachine); ok && !d.Online {
				p.Status = mc(l, "status_machine_offline")
			}
		case p.Effective.Model == "":
			p.Status = mc(l, "status_no_model")
		case e != nil:
			p.Status = i18n.Localize(e, l)
		case config.APIKey == "" && config.APIKeyFile == "":
			p.Status = mc(l, "status_no_credentials")
		default:
			if pause := ai.Held(config); pause != nil {
				p.Status, p.Limit = pause.Text(), pause
			}
		}
	} else if p.Kind == "plugin" {
		for _, provider := range providers {
			if provider.ID == p.Effective.Provider && provider.Status != "" {
				p.Status = provider.Status
				break
			}
		}
	} else if p.Kind == "launcher" && p.MachineID != "" {
		if d, ok := s.device(ctx, p.MachineID); ok {
			if !d.Online {
				p.Status = mc(l, "status_machine_offline")
			} else if d.Version != "" && !d.ModelConfiguration {
				p.Status = mc(l, "status_node_outdated")
			}
		}
	}
	if readOnly {
		p.Fields = []string{}
		for _, category := range modelPurposes {
			if category.ID == recordID {
				p.InheritedFrom = purposeName(l, category.ID)
				break
			}
		}
	}
	return p, nil
}

func (s *Service) modelConfigRoutes() {
	s.handle("GET /api/v1/model-config", func(w http.ResponseWriter, r *http.Request) {
		// Every purpose resolves against the same provider list and records: each key is read once (read-only).
		ctx := withSettingsMemo(r.Context())
		providers := s.modelProviders(ctx)
		purposes := []ModelPurpose{}
		for _, id := range modelConfigIDs {
			p, err := s.modelPurpose(ctx, id, providers)
			if err != nil {
				apierr.Write(w, 500, err)
				return
			}
			purposes = append(purposes, p)
		}
		// The extensions' own (model_rpc.go), after the categories: each with its own record, like Lark /agent.
		for _, x := range s.modelExtensions(ctx) {
			p, err := s.modelPurpose(ctx, assistantwire.ExtensionPurposePrefix+x.StorageKey(), providers)
			if err != nil {
				apierr.Write(w, 500, err)
				return
			}
			purposes = append(purposes, p)
		}
		s.addModelUsage(ctx, purposes)
		apierr.WriteJSON(w, map[string]any{"purposes": purposes, "providers": providers})
	})
	detail := func(w http.ResponseWriter, r *http.Request) {
		// Read-only, also after update's write: a memo of its own, made after the write.
		ctx := withSettingsMemo(r.Context())
		providers := s.modelProviders(ctx)
		p, err := s.modelPurpose(ctx, r.PathValue("id"), providers)
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, errModelPurposeNotFound) {
				status = http.StatusNotFound
			}
			apierr.Write(w, status, err)
			return
		}
		apierr.WriteJSON(w, map[string]any{"purpose": p, "providers": providers})
	}
	s.handle("GET /api/v1/model-config/purposes/{id}", detail)
	s.handle("GET /api/v1/model-config/providers/{id}/models", s.providerModels)
	// Both verbs keep sparse updates and the same revision-checked write path.
	update := func(w http.ResponseWriter, r *http.Request) {
		var in modelPatch
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&in); err != nil {
			apierr.Write(w, 400, err)
			return
		}
		if in.Revision == nil || *in.Revision < 0 {
			apierr.Write(w, 400, i18n.Err("assistant-models.err_revision_required"))
			return
		}
		s.models.mu.Lock()
		defer s.models.mu.Unlock()
		ctx, id := r.Context(), r.PathValue("id")
		providers := s.modelProviders(ctx)
		p, err := s.modelPurpose(ctx, id, providers)
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, errModelPurposeNotFound) {
				status = http.StatusNotFound
			}
			apierr.Write(w, status, err)
			return
		}
		if len(p.Fields) == 0 {
			apierr.Write(w, http.StatusBadRequest, i18n.Err("assistant-models.err_purpose_readonly"))
			return
		}
		if p.Revision != *in.Revision {
			apierr.Write(w, 409, errModelConflict)
			return
		}
		if in.ConfigDir != nil && string(in.ConfigDir) != "null" && len(p.ConfigDirs) == 0 {
			apierr.Write(w, 400, i18n.Err("assistant-models.err_config_dir_assistant_only"))
			return
		}
		b, err := patchModel(p.Override, in)
		if err != nil {
			apierr.Write(w, 400, err)
			return
		}
		var candidates *candidateSetting
		if in.Candidates != nil {
			if candidates, err = s.patchCandidates(ctx, p, in.Candidates); err != nil {
				apierr.Write(w, 400, err)
				return
			}
		}
		if p.Kind == "launcher" { // passed to an agent as --model: a model id (#1644)
			if err := checkModelID(b.Model); err != nil {
				apierr.Write(w, 400, err)
				return
			}
		}
		base, _, err := s.modelBaseline(ctx, p)
		if err != nil {
			apierr.Write(w, 500, err)
			return
		}
		effective := effectiveModel(p, base, b)
		if body, err := s.triageInUse(ctx, id, effective); err != nil {
			apierr.Write(w, http.StatusServiceUnavailable, err)
			return
		} else if body != nil { // plugins that need it are on
			apierr.WriteBody(w, http.StatusUnprocessableEntity, body)
			return
		}
		if in.Effort != nil && string(in.Effort) != "null" && p.Kind == "api" {
			config, e := s.apiConfig(ctx, effective)
			if e != nil {
				apierr.Write(w, 400, e)
				return
			}
			if !messagesAPI(config.API) && config.API != "responses" && config.API != "chat" {
				apierr.Write(w, 400, i18n.Err("assistant-models.err_api_effort"))
				return
			}
		}
		if b != (ModelBinding{}) {
			if err = s.validateModel(ctx, p, effective, providers); err != nil {
				apierr.Write(w, 400, err)
				return
			}
		}
		if err = s.writeModelRecord(ctx, id, p.Revision, b, candidates, in.Candidates != nil); err != nil {
			status := 500
			if errors.Is(err, errModelConflict) {
				status = 409
			}
			apierr.Write(w, status, err)
			return
		}
		detail(w, r)
	}
	s.handle("PATCH /api/v1/model-config/purposes/{id}", update)
	s.handle("PUT /api/v1/model-config/purposes/{id}", update)
}
