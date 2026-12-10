package node

import (
	"context"
	"encoding/json"

	"github.com/nwverse/persona/server/internal/rpc"
)

func localConnector(_ context.Context, method string, _ json.RawMessage) (any, error) {
	if method == "connector.list" {
		return map[string]any{"connectors": []any{}}, nil
	}
	return nil, &rpc.Error{Message: "local connectors are disabled in this slim build"}
}
