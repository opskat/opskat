package oss_svc_test

import (
	"context"
	"testing"

	oss_svc "github.com/opskat/opskat/internal/service/oss_svc"
	"github.com/opskat/opskat/internal/service/oss_svc/mock_ossclient"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"
)

func page(items ...oss_svc.ObjectItem) *oss_svc.ListObjectsPage {
	return &oss_svc.ListObjectsPage{Items: items}
}

func TestListObjectsWithSplitsPrefixesAndObjects(t *testing.T) {
	ctrl := gomock.NewController(t)
	c := mock_ossclient.NewMockClient(ctrl)
	c.EXPECT().ListObjects(gomock.Any(), "assets-prod", "images/", 200, "").Return(page(
		oss_svc.ObjectItem{Key: "images/thumbnails/", IsPrefix: true},
		oss_svc.ObjectItem{Key: "images/hero.jpg", Size: 2516480},
	), nil)

	res, err := oss_svc.ListObjectsWith(context.Background(), c, "assets-prod", "images/", 0, "")
	require.NoError(t, err)
	assert.Equal(t, []string{"images/thumbnails/"}, res.Prefixes)
	require.Len(t, res.Objects, 1)
	assert.Equal(t, "images/hero.jpg", res.Objects[0].Key)
	assert.False(t, res.IsTruncated)
	assert.Empty(t, res.NextContinuationToken)
}

// 只丢弃「就是当前前缀」那一条 folder marker：同名前缀、父前缀、兄弟前缀都要保留。
func TestListObjectsWithOmitsOnlyTheExactCurrentPrefix(t *testing.T) {
	cases := []struct {
		name       string
		prefix     string
		items      []oss_svc.ObjectItem
		wantPrefix []string
		wantKeys   []string
	}{
		{
			name:   "drops the current folder marker",
			prefix: "docs/",
			items: []oss_svc.ObjectItem{
				{Key: "docs/", IsPrefix: true},
				{Key: "docs/archive/", IsPrefix: true},
				{Key: "docs/readme.pdf", Size: 1024},
			},
			wantPrefix: []string{"docs/archive/"},
			wantKeys:   []string{"docs/readme.pdf"},
		},
		{
			name:   "keeps prefixes that merely start the same way",
			prefix: "parent/",
			items: []oss_svc.ObjectItem{
				{Key: "parent/", IsPrefix: true},
				{Key: "parent-empty/", IsPrefix: true},
				{Key: "parent/empty/", IsPrefix: true},
			},
			wantPrefix: []string{"parent-empty/", "parent/empty/"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := mock_ossclient.NewMockClient(gomock.NewController(t))
			c.EXPECT().ListObjects(gomock.Any(), "assets-prod", tc.prefix, 200, "").Return(page(tc.items...), nil)

			res, err := oss_svc.ListObjectsWith(context.Background(), c, "assets-prod", tc.prefix, 0, "")
			require.NoError(t, err)
			assert.Equal(t, tc.wantPrefix, res.Prefixes)
			require.Len(t, res.Objects, len(tc.wantKeys))
			for i, key := range tc.wantKeys {
				assert.Equal(t, key, res.Objects[i].Key)
			}
		})
	}
}

func TestListObjectsWithEmptyFolderMarkerReturnsEmptyListing(t *testing.T) {
	ctrl := gomock.NewController(t)
	c := mock_ossclient.NewMockClient(ctrl)
	c.EXPECT().ListObjects(gomock.Any(), "assets-prod", "empty/", 200, "").Return(page(
		oss_svc.ObjectItem{Key: "empty/", IsPrefix: true},
	), nil)

	res, err := oss_svc.ListObjectsWith(context.Background(), c, "assets-prod", "empty/", 0, "")
	require.NoError(t, err)
	assert.Equal(t, []string{}, res.Prefixes)
	assert.Equal(t, []oss_svc.ObjectItem{}, res.Objects)
}

// 空 bucket/前缀应序列化为 JSON "[]" 而非 "null"。
func TestListObjectsWithEmptyBucketReturnsEmptySlicesNotNil(t *testing.T) {
	ctrl := gomock.NewController(t)
	c := mock_ossclient.NewMockClient(ctrl)
	c.EXPECT().ListObjects(gomock.Any(), "empty-bucket", "", 200, "").Return(page(), nil)

	res, err := oss_svc.ListObjectsWith(context.Background(), c, "empty-bucket", "", 0, "")
	require.NoError(t, err)
	assert.Equal(t, []string{}, res.Prefixes)
	assert.Equal(t, []oss_svc.ObjectItem{}, res.Objects)
	assert.NotNil(t, res.Prefixes)
	assert.NotNil(t, res.Objects)
}

func TestListObjectsWithPreservesOpaqueContinuationToken(t *testing.T) {
	ctrl := gomock.NewController(t)
	c := mock_ossclient.NewMockClient(ctrl)
	c.EXPECT().ListObjects(gomock.Any(), "b", "docs/", 2, "page-1").Return(&oss_svc.ListObjectsPage{
		Items: []oss_svc.ObjectItem{
			{Key: "docs/archive/", IsPrefix: true},
			{Key: "docs/b.md", Size: 20},
		},
		IsTruncated: true, NextContinuationToken: "page-2",
	}, nil)

	res, err := oss_svc.ListObjectsWith(context.Background(), c, "b", "docs/", 2, "page-1")
	require.NoError(t, err)
	assert.True(t, res.IsTruncated)
	assert.Equal(t, "page-2", res.NextContinuationToken)
	assert.Equal(t, []string{"docs/archive/"}, res.Prefixes)
	require.Len(t, res.Objects, 1)
	assert.Equal(t, "docs/b.md", res.Objects[0].Key)
}

func TestListObjectsWithSortsContentsAndPrefixesForStableOutput(t *testing.T) {
	ctrl := gomock.NewController(t)
	c := mock_ossclient.NewMockClient(ctrl)
	c.EXPECT().ListObjects(gomock.Any(), "b", "", 3, "").Return(page(
		oss_svc.ObjectItem{Key: "z.txt", Size: 1},
		oss_svc.ObjectItem{Key: "p2/", IsPrefix: true},
		oss_svc.ObjectItem{Key: "p1/", IsPrefix: true},
	), nil)

	res, err := oss_svc.ListObjectsWith(context.Background(), c, "b", "", 3, "")
	require.NoError(t, err)
	assert.Equal(t, []string{"p1/", "p2/"}, res.Prefixes)
	require.Len(t, res.Objects, 1)
	assert.Equal(t, "z.txt", res.Objects[0].Key)
}
