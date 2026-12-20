package transport

import "testing"

func TestFileAccessAfterDowngrade(t *testing.T) {
	role := "control"
	c := &ClientConn{role: func() string { return role }}
	for _, op := range []string{"fs.readFile", "fs.createFile", "fs.writeFile"} {
		if !c.allowed(op) {
			t.Fatal(op)
		}
	}
	role = "view"
	if !c.allowed("fs.readFile") || c.allowed("fs.createFile") || c.allowed("fs.writeFile") {
		t.Fatal("downgrade not applied")
	}
	role = ""
	if c.allowed("fs.readFile") || c.allowed("fs.createFile") {
		t.Fatal("revocation not applied")
	}
}
