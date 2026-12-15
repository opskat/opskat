package xfer

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/pkg/transfer"
	"github.com/opskat/opskat/internal/service/xfer_svc"
)

func TestStartTransferValidation(t *testing.T) {
	b := New(context.Background(), nil, nil, nil)

	tests := []struct {
		name string
		req  xfer_svc.StartTransferRequest
	}{
		{
			name: "empty items",
			req: xfer_svc.StartTransferRequest{
				Src: xfer_svc.Source{Kind: xfer_svc.SourceKindLocal},
				Dst: xfer_svc.Source{Kind: xfer_svc.SourceKindSSH, SessionID: "s1"},
			},
		},
		{
			name: "local to local rejected",
			req: xfer_svc.StartTransferRequest{
				Src:   xfer_svc.Source{Kind: xfer_svc.SourceKindLocal},
				Dst:   xfer_svc.Source{Kind: xfer_svc.SourceKindLocal},
				Items: []xfer_svc.TransferItem{{SrcPath: "/a", DstPath: "/b"}},
			},
		},
		{
			name: "invalid kind",
			req: xfer_svc.StartTransferRequest{
				Src:   xfer_svc.Source{Kind: "ftp"},
				Dst:   xfer_svc.Source{Kind: xfer_svc.SourceKindLocal},
				Items: []xfer_svc.TransferItem{{SrcPath: "/a", DstPath: "/b"}},
			},
		},
		{
			name: "ssh missing sessionId",
			req: xfer_svc.StartTransferRequest{
				Src:   xfer_svc.Source{Kind: xfer_svc.SourceKindSSH},
				Dst:   xfer_svc.Source{Kind: xfer_svc.SourceKindLocal},
				Items: []xfer_svc.TransferItem{{SrcPath: "/a", DstPath: "/b"}},
			},
		},
		{
			name: "oss missing bucket",
			req: xfer_svc.StartTransferRequest{
				Src:   xfer_svc.Source{Kind: xfer_svc.SourceKindOSS, AssetID: 1},
				Dst:   xfer_svc.Source{Kind: xfer_svc.SourceKindLocal},
				Items: []xfer_svc.TransferItem{{SrcPath: "a", DstPath: "/b"}},
			},
		},
		{
			name: "empty item dstPath",
			req: xfer_svc.StartTransferRequest{
				Src:   xfer_svc.Source{Kind: xfer_svc.SourceKindLocal},
				Dst:   xfer_svc.Source{Kind: xfer_svc.SourceKindSSH, SessionID: "s1"},
				Items: []xfer_svc.TransferItem{{SrcPath: "/a", DstPath: ""}},
			},
		},
		{
			name: "relative local srcPath rejected",
			req: xfer_svc.StartTransferRequest{
				Src:   xfer_svc.Source{Kind: xfer_svc.SourceKindLocal},
				Dst:   xfer_svc.Source{Kind: xfer_svc.SourceKindSSH, SessionID: "s1"},
				Items: []xfer_svc.TransferItem{{SrcPath: "../secret.txt", DstPath: "/tmp/secret.txt"}},
			},
		},
		{
			name: "relative local dstPath rejected",
			req: xfer_svc.StartTransferRequest{
				Src:   xfer_svc.Source{Kind: xfer_svc.SourceKindSSH, SessionID: "s1"},
				Dst:   xfer_svc.Source{Kind: xfer_svc.SourceKindLocal},
				Items: []xfer_svc.TransferItem{{SrcPath: "/tmp/a.txt", DstPath: "relative/a.txt"}},
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			id, err := b.StartTransfer(tt.req)
			require.Error(t, err)
			assert.Empty(t, id)
		})
	}
}

func TestFinalTransferEventMapping(t *testing.T) {
	doneEv := finalTransferEvent(xfer_svc.Result{
		TransferID:     "xfer-1",
		Skipped:        []string{"/tmp/link"},
		FilesCompleted: 3,
		FilesTotal:     3,
		BytesDone:      20_000_000,
		BytesTotal:     20_000_000,
	})
	assert.Equal(t, transfer.StatusDone, doneEv.Status)
	assert.Equal(t, []string{"/tmp/link"}, doneEv.Skipped)
	assert.Equal(t, 3, doneEv.FilesCompleted)
	assert.Equal(t, 3, doneEv.FilesTotal)
	assert.EqualValues(t, 20_000_000, doneEv.BytesDone)
	assert.EqualValues(t, 20_000_000, doneEv.BytesTotal)
	assert.Empty(t, doneEv.Error)

	cancelEv := finalTransferEvent(xfer_svc.Result{
		TransferID: "xfer-2",
		Err:        context.Canceled,
	})
	assert.Equal(t, transfer.StatusCancelled, cancelEv.Status)
	assert.Empty(t, cancelEv.Error)

	errEv := finalTransferEvent(xfer_svc.Result{
		TransferID: "xfer-3",
		Err:        errors.New("session closed"),
	})
	assert.Equal(t, transfer.StatusError, errEv.Status)
	assert.Equal(t, "session closed", errEv.Error)

	partialEv := finalTransferEvent(xfer_svc.Result{
		TransferID: "xfer-4",
		Failed: []xfer_svc.FailedItem{
			{SrcPath: "/a", DstPath: "/b", Error: "permission denied"},
		},
	})
	assert.Equal(t, transfer.StatusError, partialEv.Status)
	assert.Contains(t, partialEv.Error, "permission denied")
	require.Len(t, partialEv.Failed, 1)
}

func TestEmitNoopWhenWailsCtxUnset(t *testing.T) {
	b := New(context.Background(), nil, nil, nil)
	assert.NotPanics(t, func() {
		b.emit("transfer:progress:xfer-1", transfer.Progress{TransferID: "xfer-1", Status: transfer.StatusDone})
	})
}
