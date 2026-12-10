package ai_provider_svc

import (
	"context"
	"errors"
	"testing"

	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo/mock_ai_provider_repo"
	"github.com/opskat/opskat/pkg/extwire"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"
	"gorm.io/gorm"
)

func TestResolveModelRef(t *testing.T) {
	oldRepo := ai_provider_repo.AIProvider()
	t.Cleanup(func() { ai_provider_repo.RegisterAIProvider(oldRepo) })

	provider := &ai_provider_entity.AIProvider{ID: 3, Type: "openai"}
	require.NoError(t, provider.SetModels([]ai_provider_entity.ProviderModel{{ID: "gpt-a"}, {ID: "gpt-b", DisplayName: "B"}}))

	t.Run("model under the provider", func(t *testing.T) {
		repo := mock_ai_provider_repo.NewMockAIProviderRepo(gomock.NewController(t))
		ai_provider_repo.RegisterAIProvider(repo)
		repo.EXPECT().Find(gomock.Any(), int64(3)).Return(provider, nil)

		p, m, err := ResolveModelRef(context.Background(), extwire.ModelRef{ProviderID: 3, Model: "gpt-b"})

		require.NoError(t, err)
		require.Equal(t, int64(3), p.ID)
		require.Equal(t, "gpt-b", m.ID)
	})

	t.Run("model not under the provider", func(t *testing.T) {
		repo := mock_ai_provider_repo.NewMockAIProviderRepo(gomock.NewController(t))
		ai_provider_repo.RegisterAIProvider(repo)
		repo.EXPECT().Find(gomock.Any(), int64(3)).Return(provider, nil)

		_, _, err := ResolveModelRef(context.Background(), extwire.ModelRef{ProviderID: 3, Model: "other"})

		require.ErrorIs(t, err, ErrModelNotFound)
	})

	t.Run("missing provider", func(t *testing.T) {
		repo := mock_ai_provider_repo.NewMockAIProviderRepo(gomock.NewController(t))
		ai_provider_repo.RegisterAIProvider(repo)
		repo.EXPECT().Find(gomock.Any(), int64(9)).Return(nil, gorm.ErrRecordNotFound)

		_, _, err := ResolveModelRef(context.Background(), extwire.ModelRef{ProviderID: 9, Model: "gpt-a"})

		require.ErrorIs(t, err, ErrModelNotFound)
	})

	t.Run("repository failure is not a missing model", func(t *testing.T) {
		repo := mock_ai_provider_repo.NewMockAIProviderRepo(gomock.NewController(t))
		ai_provider_repo.RegisterAIProvider(repo)
		repo.EXPECT().Find(gomock.Any(), int64(3)).Return(nil, errors.New("database offline"))

		_, _, err := ResolveModelRef(context.Background(), extwire.ModelRef{ProviderID: 3, Model: "gpt-a"})

		require.ErrorContains(t, err, "database offline")
		require.NotErrorIs(t, err, ErrModelNotFound)
	})
}
