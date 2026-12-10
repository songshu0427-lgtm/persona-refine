package extmgr

import (
	"context"
)

// Store is the hub's Postgres as this code keeps its state in it (internal/db).
type Store interface {
	Setting(ctx context.Context, key string, out any) (bool, error)
	PutSetting(ctx context.Context, key string, v any) error
}

// secretStore keeps the connectors' credentials (connector_secrets).
type secretStore interface {
	ConnectorSecret(ctx context.Context, connector string) (string, bool, error)
	PutConnectorSecret(ctx context.Context, connector, sealed string) error
	DeleteConnectorSecret(ctx context.Context, connector string) error
}

// sendStore is the once-only guard of sends (sent_messages).
type sendStore interface {
	ClaimSend(ctx context.Context, id, machine, session string) (string, error)
	SettleSend(ctx context.Context, id, state string) error
}
