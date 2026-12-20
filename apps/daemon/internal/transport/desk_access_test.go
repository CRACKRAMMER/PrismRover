package transport

import "testing"

func TestDeskDeviceDowngrade(t *testing.T) {
	role := "control"
	c := &ClientConn{role: func() string { return role }}
	for _, method := range []string{"desk.edit", "reference.preview", "thread.prompt", "thread.fork"} {
		role = "control"
		if !c.allowed(method) {
			t.Fatal(method)
		}
		role = "view"
		if c.allowed(method) || !c.allowed("thread.list") {
			t.Fatal(method)
		}
		role = "revoked"
		if c.allowed(method) || c.allowed("thread.list") {
			t.Fatal("revoked")
		}
	}
}
