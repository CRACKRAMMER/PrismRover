package transport

import "testing"

func TestModelAccess(t *testing.T) {
	role := "view"
	c := &ClientConn{role: func() string { return role }}
	if c.allowed("agent.listModels") {
		t.Fatal("view-only device can run model discovery")
	}
	role = "control"
	if !c.allowed("agent.listModels") {
		t.Fatal("control device cannot list models")
	}
}
