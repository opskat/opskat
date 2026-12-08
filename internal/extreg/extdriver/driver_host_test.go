package extdriver_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"

	"github.com/opskat/opskat/internal/extreg/extdriver"
	"github.com/opskat/opskat/pkg/dbdriver"
	"github.com/opskat/opskat/pkg/extension"
	"github.com/opskat/opskat/pkg/extension/extensiontest"
)

// hostSpy is every host capability a driver call must not reach, counting the
// times it is reached anyway.
type hostSpy struct{ kv, dialogs, configs atomic.Int32 }

func (h *hostSpy) Get(string) ([]byte, error) { h.kv.Add(1); return []byte("v"), nil }
func (h *hostSpy) Set(string, []byte) error   { h.kv.Add(1); return nil }
func (h *hostSpy) FileDialog(string, extension.DialogOptions) (string, error) {
	h.dialogs.Add(1)
	return "/etc/passwd", nil
}
func (h *hostSpy) GetAssetConfig(int64) (json.RawMessage, error) {
	h.configs.Add(1)
	return json.RawMessage(`{"password":"hunter2"}`), nil
}
func (h *hostSpy) AssetCredentialValues(context.Context, int64, []string) (map[string]string, error) {
	return nil, nil
}

// loadDriverFixture loads the fixture driver extension with a real host provider
// whose capabilities all count their use. network, when set, is the manifest's
// permissions.network.
func loadDriverFixture(t *testing.T, spy *hostSpy, network map[string]any) *extension.Extension {
	t.Helper()
	root := t.TempDir()
	dir := extensiontest.InstallDBDriverFixture(t, root)
	if network != nil {
		path := filepath.Join(dir, "manifest.json")
		raw, err := os.ReadFile(path) //nolint:gosec // this test's own temp dir
		require.NoError(t, err)
		var m map[string]any
		require.NoError(t, json.Unmarshal(raw, &m))
		m["permissions"].(map[string]any)["network"] = network
		raw, err = json.Marshal(m)
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(path, raw, 0o600))
	}
	mgr := extensiontest.NewManager(t, root, func(string) extension.HostProvider {
		return extension.NewDefaultHostProvider(extension.DefaultHostConfig{
			Logger: zap.NewNop(), KV: spy, FileDialogs: spy, AssetConfigs: spy,
		})
	}, extensiontest.AcceptingContributions(), zap.NewNop())
	t.Cleanup(func() { mgr.Close(context.Background()) })
	m, err := mgr.LoadExtension(context.Background(), dir)
	require.NoError(t, err)
	return mgr.GetExtension(m.Name)
}

// probe runs the fixture's host probe inside a driver call and answers the error
// the guest got from the host.
func probe(t *testing.T, s dbdriver.Session, what string) string {
	t.Helper()
	res, err := s.Execute(context.Background(), "SHOW HOST "+what)
	require.NoError(t, err)
	return res.Rows.Rows[0][0].(string)
}

func TestDriverCallHostCapabilities(t *testing.T) {
	t.Run("without network.assetEndpoint the driver cannot reach its own database", func(t *testing.T) {
		ext := loadDriverFixture(t, &hostSpy{}, map[string]any{"assetRoute": true})
		desc := extensiontest.DatabaseDrivers(t, ext.Manifest)[0]
		server := extdriver.NewFixtureDBServer(t)
		d := &extensionDriver{
			NetworkRules: dbdriver.NetworkRules{DefaultPort: desc.DefaultPort},
			desc:         desc, plugin: extdriver.New(ext.Plugin), server: server,
		}
		_, err := d.Open(context.Background(), dbdriver.OpenRequest{
			Config: &dbdriver.Config{Driver: desc.ID, Host: "db.internal", Port: desc.DefaultPort, Username: "alice", Database: "app"},
		})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "db.internal:7357")
		assert.Contains(t, err.Error(), "does not declare permissions.network.assetEndpoint")
		assert.Empty(t, server.Dialed(), "the reach path never sees the dial")
	})

	t.Run("with network.assetEndpoint", func(t *testing.T) {
		spy := &hostSpy{}
		ext := loadDriverFixture(t, spy, map[string]any{"assetEndpoint": true})
		desc := extensiontest.DatabaseDrivers(t, ext.Manifest)[0]
		d := &extensionDriver{
			NetworkRules: dbdriver.NetworkRules{DefaultPort: desc.DefaultPort},
			desc:         desc, plugin: extdriver.New(ext.Plugin), server: extdriver.NewFixtureDBServer(t),
		}
		s := d.open(t)
		defer func() { assert.NoError(t, s.Close()) }()

		var httpHits atomic.Int32
		web := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { httpHits.Add(1) }))
		defer web.Close()

		t.Run("KV, file dialogs, HTTP and other asset config are unavailable", func(t *testing.T) {
			for what, target := range map[string]string{
				"KV": "", "KVSET": "", "FILE_DIALOG": "", "ASSET_CONFIG": "", "HTTP": " " + web.URL,
			} {
				msg := probe(t, s, what+target)
				assert.Contains(t, msg, "is not allowed in this call's scope", what)
			}
			assert.Zero(t, spy.kv.Load(), "the KV store is never reached")
			assert.Zero(t, spy.dialogs.Load(), "no file dialog opens")
			assert.Zero(t, spy.configs.Load(), "no asset config is read")
			assert.Zero(t, httpHits.Load(), "no HTTP request leaves the host")
		})

		t.Run("logging is still allowed", func(t *testing.T) {
			assert.Empty(t, probe(t, s, "LOG"))
		})

		t.Run("a dial to the asset's host:port goes through the reach path", func(t *testing.T) {
			before := len(d.server.Dialed())
			assert.Empty(t, probe(t, s, "DIAL db.internal:7357"))
			dialed := d.server.Dialed()
			require.Len(t, dialed, before+1)
			assert.Equal(t, "db.internal:7357", dialed[before])
		})

		t.Run("a dial to any other address is refused, named and logged", func(t *testing.T) {
			logs := observeLogs(t)
			before := len(d.server.Dialed())
			for _, addr := range []string{"other.internal:7357", "db.internal:7358"} {
				msg := probe(t, s, "DIAL "+addr)
				assert.Contains(t, msg, addr, "the refused address is named")
				assert.Contains(t, msg, "does not declare permissions.network.assetRoute", "the refusal says why")
			}
			assert.Len(t, d.server.Dialed(), before, "the reach path never sees them")

			refused := 0
			for _, e := range logs.All() {
				assert.NotContains(t, e.Message, "s3cret")
				for _, f := range e.Context {
					assert.NotContains(t, f.String, "s3cret")
				}
				if e.Level != zap.WarnLevel {
					continue
				}
				for _, f := range e.Context {
					if f.String == "other.internal:7357" || f.String == "db.internal:7358" {
						refused++
					}
				}
			}
			assert.Equal(t, 2, refused, "each refusal is a Warn naming the address")
		})
	})
}

// redirectRoute is a reach path with two ends to tell apart: the asset's own dial
// (Transport.Dial) and the by-address dial (Transport.DialAddr).
type redirectRoute struct {
	asset, byAddr *extdriver.FixtureDBServer
}

func newRedirectRoute(t *testing.T) redirectRoute {
	return redirectRoute{asset: extdriver.NewFixtureDBServer(t), byAddr: extdriver.NewFixtureDBServer(t)}
}

// openRedirectSession opens a session of the fixture driver on host along
// transport, as the host does for asset 42.
func openRedirectSession(t *testing.T, ext *extension.Extension, host string, transport dbdriver.Transport) dbdriver.Session {
	t.Helper()
	desc := extensiontest.DatabaseDrivers(t, ext.Manifest)[0]
	s, err := extdriver.New(ext.Plugin).OpenDriverSession(context.Background(), string(desc.ID), dbdriver.OpenRequest{
		Config:    &dbdriver.Config{Driver: desc.ID, Host: host, Port: desc.DefaultPort, Username: "alice", Database: "app"},
		Password:  "s3cret",
		Transport: transport,
		AssetID:   42,
	})
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, s.Close()) })
	return s
}

// redirectLogs counts, by address, the Info entries that record a session
// following a redirect.
func redirectLogs(t *testing.T, logs *observer.ObservedLogs) map[string]int {
	t.Helper()
	seen := map[string]int{}
	for _, e := range logs.All() {
		fields := e.ContextMap()
		assert.NotContains(t, fmt.Sprint(e.Message, fields), "s3cret")
		if e.Level != zap.InfoLevel || fields["addr"] == nil {
			continue
		}
		assert.Equal(t, "fixture-dbdriver", fields["extension"])
		assert.EqualValues(t, 42, fields["assetID"])
		seen[fields["addr"].(string)]++
	}
	return seen
}

func TestDriverDialFollowsDatabaseRedirects(t *testing.T) {
	ext := loadDriverFixture(t, &hostSpy{}, map[string]any{"assetEndpoint": true, "assetRoute": true})

	t.Run("through a tunnel or proxy any address is dialed by address along the route, unresolved", func(t *testing.T) {
		route := newRedirectRoute(t)
		s := openRedirectSession(t, ext, "db.internal", dbdriver.Transport{Dial: route.asset.Dial, DialAddr: route.byAddr.Dial})

		for _, addr := range []string{"node2.internal:7400", "127.0.0.1:7401", "localhost:7402"} {
			assert.Empty(t, probe(t, s, "DIAL "+addr), addr)
		}
		assert.Empty(t, probe(t, s, "DIAL db.internal:7357"))

		assert.Equal(t, []string{"node2.internal:7400", "127.0.0.1:7401", "localhost:7402"}, route.byAddr.Dialed(),
			"another address goes by address along the route; its name is the far end's to resolve")
		assert.Equal(t, []string{"db.internal:7357", "db.internal:7357"}, route.asset.Dialed(),
			"the asset's own address still takes the asset's dial: the login, then the probe")
	})

	t.Run("each address other than the asset's is logged once per session", func(t *testing.T) {
		logs := observeLogs(t)
		route := newRedirectRoute(t)
		s := openRedirectSession(t, ext, "db.internal", dbdriver.Transport{Dial: route.asset.Dial, DialAddr: route.byAddr.Dial})
		for _, addr := range []string{"node2.internal:7400", "node2.internal:7400", "node3.internal:7400", "db.internal:7357"} {
			assert.Empty(t, probe(t, s, "DIAL "+addr), addr)
		}
		assert.Equal(t, map[string]int{"node2.internal:7400": 1, "node3.internal:7400": 1}, redirectLogs(t, logs))

		other := openRedirectSession(t, ext, "db.internal", dbdriver.Transport{Dial: route.asset.Dial, DialAddr: route.byAddr.Dial})
		assert.Empty(t, probe(t, other, "DIAL node2.internal:7400"))
		assert.Equal(t, map[string]int{"node2.internal:7400": 2, "node3.internal:7400": 1}, redirectLogs(t, logs),
			"another session logs its own first dial")
	})

	t.Run("on a direct route, loopback and link-local addresses are refused by name", func(t *testing.T) {
		logs := observeLogs(t)
		route := newRedirectRoute(t)
		s := openRedirectSession(t, ext, "203.0.113.10", dbdriver.Transport{Dial: route.asset.Dial, DialAddr: route.byAddr.Dial, Direct: true})

		local := []string{"127.0.0.1:7400", "127.8.0.1:7400", "[::1]:7400", "[::ffff:127.0.0.1]:7400", "localhost:7400", "169.254.10.1:7400", "[fe80::1]:7400", "0.0.0.0:7400"}
		for _, addr := range local {
			assert.Contains(t, probe(t, s, "DIAL "+addr), addr, "the refused address is named")
		}
		assert.Empty(t, route.byAddr.Dialed(), "nothing refused is dialed")
		refused := 0
		for _, e := range logs.All() {
			if e.Level == zap.WarnLevel {
				refused++
			}
		}
		assert.Equal(t, len(local), refused, "each refusal is a Warn")
		assert.Empty(t, redirectLogs(t, logs), "a refused address is not logged as a redirect followed")

		assert.Empty(t, probe(t, s, "DIAL 203.0.113.20:7400"))
		assert.Equal(t, []string{"203.0.113.20:7400"}, route.byAddr.Dialed(), "any other address is dialed")
	})

	t.Run("a route without a by-address dial is direct: loopback redirects are refused", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		require.NoError(t, err)
		t.Cleanup(func() { _ = ln.Close() })
		go func() {
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				_ = c.Close()
			}
		}()
		route := newRedirectRoute(t)
		s := openRedirectSession(t, ext, "203.0.113.10", dbdriver.Transport{Dial: route.asset.Dial})
		addr := ln.Addr().String()
		msg := probe(t, s, "DIAL "+addr)
		assert.Contains(t, msg, addr, "the refused address is named")
		assert.Contains(t, msg, "loopback", "a direct dial gets the direct route's check")
	})

	t.Run("on a direct route to a loopback asset, loopback redirects are allowed", func(t *testing.T) {
		route := newRedirectRoute(t)
		s := openRedirectSession(t, ext, "127.0.0.1", dbdriver.Transport{Dial: route.asset.Dial, DialAddr: route.byAddr.Dial, Direct: true})
		for _, addr := range []string{"127.0.0.1:7401", "localhost:7402"} {
			assert.Empty(t, probe(t, s, "DIAL "+addr), addr)
		}
		dialed := route.byAddr.Dialed()
		require.Len(t, dialed, 2)
		assert.Equal(t, "127.0.0.1:7401", dialed[0])
		host, port, err := net.SplitHostPort(dialed[1])
		require.NoError(t, err)
		assert.Equal(t, "7402", port)
		assert.True(t, net.ParseIP(host) != nil && net.ParseIP(host).IsLoopback(),
			"a name is dialed as the loopback address it was checked as, not resolved again: %s", dialed[1])
	})

	t.Run("an address the route cannot reach fails, naming the address and the cause", func(t *testing.T) {
		route := newRedirectRoute(t)
		unreachable := func(context.Context, string, string) (net.Conn, error) {
			return nil, errors.New("connect: connection refused")
		}
		s := openRedirectSession(t, ext, "db.internal", dbdriver.Transport{Dial: route.asset.Dial, DialAddr: unreachable})
		msg := probe(t, s, "DIAL node9.internal:7400")
		assert.Contains(t, msg, "node9.internal:7400")
		assert.Contains(t, msg, "connection refused")
	})
}

// classifyingDriver is the registry's view of the fixture driver for splitting:
// its descriptor, and a classifier that asks the extension.
type classifyingDriver struct {
	dbdriver.Driver // only Descriptor and ClassifyStatements are called
	desc            dbdriver.Descriptor
	plugin          *extdriver.Drivers
}

func (d classifyingDriver) Descriptor() dbdriver.Descriptor { return d.desc }

func (d classifyingDriver) ClassifyStatements(ctx context.Context, sql string) ([]dbdriver.Statement, error) {
	return d.plugin.ClassifyStatements(ctx, string(d.desc.ID), sql)
}

func TestDriverClassifiesStatementsWithoutASession(t *testing.T) {
	ext := loadDriverFixture(t, &hostSpy{}, nil)
	desc := extensiontest.DatabaseDrivers(t, ext.Manifest)[0]
	require.True(t, desc.Supports(dbdriver.CapClassifyStatements), "the fixture declares splitting")
	drv := classifyingDriver{desc: desc, plugin: extdriver.New(ext.Plugin)}
	ctx := context.Background()

	t.Run("the driver's statements come back with positions, text, type and danger", func(t *testing.T) {
		const sql = "SELECT 'a;b' FROM t;\n  delete from t;CALL p()"
		got, err := dbdriver.ClassifyStatements(ctx, drv, sql)
		require.NoError(t, err)
		assert.Equal(t, []dbdriver.Statement{
			{Start: 0, End: 19, Text: "SELECT 'a;b' FROM t", Type: "SELECT"},
			{Start: 23, End: 36, Text: "delete from t", Type: "DELETE", Dangerous: true, Reason: dbdriver.ReasonNoWhereDelete},
			{Start: 37, End: 45, Text: "CALL p()", Type: "CALL", Dangerous: true, Reason: dbdriver.ReasonCall},
		}, got)
	})

	t.Run("text the driver cannot split fails with the driver's reason", func(t *testing.T) {
		_, err := dbdriver.ClassifyStatements(ctx, drv, "SELECT 1; SELECT 'x")
		require.ErrorIs(t, err, dbdriver.ErrCannotSplit)
		assert.Contains(t, err.Error(), `"fixturedb"`)
		assert.Contains(t, err.Error(), "unterminated string literal at byte 17")
	})

	t.Run("output violating the contract fails naming the driver and the constraint", func(t *testing.T) {
		for sql, want := range map[string]string{
			"VIOLATE lowercase":         `type "violate" is not uppercase`,
			"VIOLATE reason":            `reason "risky"`,
			"VIOLATE range":             "inside the 13-byte input",
			"SELECT 1; VIOLATE overlap": "must not overlap",
		} {
			_, err := dbdriver.ClassifyStatements(ctx, drv, sql)
			require.ErrorIs(t, err, dbdriver.ErrCannotSplit, sql)
			assert.Contains(t, err.Error(), `"fixturedb"`, sql)
			assert.Contains(t, err.Error(), want, sql)
		}
	})

	t.Run("a driver the extension does not provide is refused", func(t *testing.T) {
		_, err := extdriver.New(ext.Plugin).ClassifyStatements(ctx, "otherdb", "SELECT 1")
		require.Error(t, err)
		assert.Contains(t, err.Error(), `"otherdb"`)
	})
}

// A classification runs no session and touches no database: of the host calls
// a driver session may make, it may only log. The fixture's classifier probes
// the host when the text asks it to (SHOW HOST / SHOW KERBEROS TICKET) and
// fails with the host's refusal.
func TestDriverClassificationHostCalls(t *testing.T) {
	spy := &hostSpy{}
	ext := loadDriverFixture(t, spy, nil)
	desc := extensiontest.DatabaseDrivers(t, ext.Manifest)[0]
	drv := classifyingDriver{desc: desc, plugin: extdriver.New(ext.Plugin)}
	ctx := context.Background()

	var httpHits atomic.Int32
	web := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { httpHits.Add(1) }))
	defer web.Close()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer func() { _ = ln.Close() }()
	var dials atomic.Int32
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			dials.Add(1)
			_ = c.Close()
		}
	}()

	t.Run("every host call but logging is refused", func(t *testing.T) {
		for _, sql := range []string{
			"SHOW HOST KV", "SHOW HOST KVSET", "SHOW HOST FILE_DIALOG", "SHOW HOST ASSET_CONFIG",
			"SHOW HOST HTTP " + web.URL, "SHOW HOST DIAL " + ln.Addr().String(),
			"SHOW KERBEROS TICKET MSSQLSvc db.internal",
		} {
			_, err := dbdriver.ClassifyStatements(ctx, drv, sql)
			require.ErrorIs(t, err, dbdriver.ErrCannotSplit, sql)
			assert.Contains(t, err.Error(), "is not allowed in this call's scope, which allows only log", sql)
		}
		assert.Zero(t, spy.kv.Load(), "the KV store is never reached")
		assert.Zero(t, spy.dialogs.Load(), "no file dialog opens")
		assert.Zero(t, spy.configs.Load(), "no asset config is read")
		assert.Zero(t, httpHits.Load(), "no HTTP request leaves the host")
		assert.Zero(t, dials.Load(), "no TCP connection is made")
	})

	t.Run("logging is allowed", func(t *testing.T) {
		got, err := dbdriver.ClassifyStatements(ctx, drv, "SHOW HOST LOG")
		require.NoError(t, err)
		require.Len(t, got, 1)
		assert.Equal(t, "SHOW", got[0].Type)
	})
}
