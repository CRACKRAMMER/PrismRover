package agent

import (
	"context"
	"time"
)

func (m *Manager) powerTick(ctx context.Context) {
	busy := m.HasWork()
	d := &m.desk
	d.Lock()
	defer d.Unlock()
	want := d.Power == "engine" || d.Power == "tasks" && busy || d.Power == "app" && d.heartbeat > time.Now().Unix()-40
	if want && d.powerFailed && time.Now().Before(d.retryPower) {
		return
	}
	if want == d.awake && (!d.powerFailed || want) {
		return
	}
	if d.release != nil {
		d.release()
		d.release = nil
	}
	d.awake = false
	d.powerFailed = false
	if want {
		release, err := inhibit(ctx)
		d.release = release
		d.awake = err == nil
		d.powerFailed = err != nil
		d.retryPower = time.Now().Add(time.Minute)
	}
	m.opts.Bus.PublishEphemeral("desk.changed", map[string]any{})
}
