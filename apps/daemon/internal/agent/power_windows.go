package agent

import (
	"context"
	"fmt"
	"runtime"
	"syscall"
)

func inhibit(ctx context.Context) (func(), error) {
	proc := syscall.NewLazyDLL("kernel32.dll").NewProc("SetThreadExecutionState")
	ready := make(chan bool)
	stop := make(chan struct{})
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		ok, _, _ := proc.Call(0x80000001)
		ready <- ok != 0
		if ok == 0 {
			return
		}
		select {
		case <-stop:
		case <-ctx.Done():
		}
		proc.Call(0x80000000)
	}()
	if !<-ready {
		return nil, fmt.Errorf("inhibition failed")
	}
	return func() { close(stop) }, nil
}
