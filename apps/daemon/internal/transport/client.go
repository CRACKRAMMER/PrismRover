package transport

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"sync/atomic"

	"github.com/coder/websocket"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// Client is a Go WebSocket JSON-RPC 2.0 client used by the `prover` CLI and tests.
type Client struct {
	ws      *websocket.Conn
	nextID  atomic.Int64
	writeMu sync.Mutex

	pendingMu sync.Mutex
	pending   map[string]chan rpcOutcome

	notifs chan protocol.Notification
	done   chan struct{}
}

type rpcOutcome struct {
	result json.RawMessage
	err    error
}

// DialOptions configures a WebSocket JSON-RPC client connection.
type DialOptions struct {
	Token       string
	LastEventID int64
}

// Dial connects to a PrismRover daemon WebSocket endpoint (e.g. ws://127.0.0.1:7420/ws).
func Dial(ctx context.Context, wsURL string, opts DialOptions) (*Client, error) {
	u, err := url.Parse(wsURL)
	if err != nil {
		return nil, fmt.Errorf("parse ws url: %w", err)
	}
	q := u.Query()
	if opts.LastEventID > 0 {
		q.Set("lastEventId", strconv.FormatInt(opts.LastEventID, 10))
	}
	u.RawQuery = q.Encode()

	dialOpts := &websocket.DialOptions{}
	if opts.Token != "" {
		dialOpts.HTTPHeader = http.Header{
			"Authorization": []string{"Bearer " + opts.Token},
		}
	}

	ws, _, err := websocket.Dial(ctx, u.String(), dialOpts)
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(16 * 1024 * 1024)

	c := &Client{
		ws:      ws,
		pending: make(map[string]chan rpcOutcome),
		notifs:  make(chan protocol.Notification, 256),
		done:    make(chan struct{}),
	}
	go c.readLoop()
	return c, nil
}

// Notifications returns a channel of incoming server push notifications.
func (c *Client) Notifications() <-chan protocol.Notification {
	return c.notifs
}

// Call invokes a JSON-RPC 2.0 method and decodes the result into out (if non-nil).
func (c *Client) Call(ctx context.Context, method string, params any, out any) error {
	idNum := c.nextID.Add(1)
	idKey := strconv.FormatInt(idNum, 10)

	var rawParams json.RawMessage
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			return fmt.Errorf("marshal params: %w", err)
		}
		rawParams = b
	}

	req := protocol.Request{
		JSONRPC: protocol.JSONRPCVersion,
		ID:      json.RawMessage(idKey),
		Method:  method,
		Params:  rawParams,
	}
	frame, err := json.Marshal(req)
	if err != nil {
		return err
	}

	ch := make(chan rpcOutcome, 1)
	c.pendingMu.Lock()
	c.pending[idKey] = ch
	c.pendingMu.Unlock()

	c.writeMu.Lock()
	err = c.ws.Write(ctx, websocket.MessageText, frame)
	c.writeMu.Unlock()
	if err != nil {
		c.pendingMu.Lock()
		delete(c.pending, idKey)
		c.pendingMu.Unlock()
		return err
	}

	select {
	case <-ctx.Done():
		c.pendingMu.Lock()
		delete(c.pending, idKey)
		c.pendingMu.Unlock()
		return ctx.Err()
	case <-c.done:
		return fmt.Errorf("websocket closed while awaiting response for %s", method)
	case outcome := <-ch:
		if outcome.err != nil {
			return outcome.err
		}
		if out != nil && len(outcome.result) > 0 {
			if err := json.Unmarshal(outcome.result, out); err != nil {
				return fmt.Errorf("decode %s result: %w", method, err)
			}
		}
		return nil
	}
}

// Close closes the underlying WebSocket connection.
func (c *Client) Close() error {
	return c.ws.Close(websocket.StatusNormalClosure, "bye")
}

func (c *Client) readLoop() {
	defer func() {
		close(c.done)
		close(c.notifs)
	}()

	for {
		_, data, err := c.ws.Read(context.Background())
		if err != nil {
			return
		}

		var probe struct {
			ID        json.RawMessage    `json:"id"`
			Method    string             `json:"method"`
			Result    json.RawMessage    `json:"result"`
			Error     *protocol.RPCError `json:"error"`
			Params    json.RawMessage    `json:"params"`
			EventID   int64              `json:"eventId"`
			Timestamp string             `json:"timestamp"`
		}
		if err := json.Unmarshal(data, &probe); err != nil {
			continue
		}

		// Server notification (has method, no id)
		if probe.Method != "" && len(probe.ID) == 0 {
			select {
			case c.notifs <- protocol.Notification{
				JSONRPC:   protocol.JSONRPCVersion,
				Method:    probe.Method,
				Params:    probe.Params,
				EventID:   probe.EventID,
				Timestamp: probe.Timestamp,
			}:
			default:
			}
			continue
		}

		// JSON-RPC response
		idKey := string(probe.ID)
		c.pendingMu.Lock()
		ch, ok := c.pending[idKey]
		if ok {
			delete(c.pending, idKey)
		}
		c.pendingMu.Unlock()

		if ok {
			if probe.Error != nil {
				ch <- rpcOutcome{err: probe.Error}
			} else {
				ch <- rpcOutcome{result: probe.Result}
			}
		}
	}
}
