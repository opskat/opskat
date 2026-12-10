package ai_provider_svc

import (
	"context"
	"errors"
	"slices"

	"gorm.io/gorm"

	"github.com/opskat/opskat/internal/model/entity/ai_provider_entity"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo"
	"github.com/opskat/opskat/pkg/extwire"
)

// ErrModelNotFound: a model ref names a provider that does not exist or a model
// the provider does not have.
var ErrModelNotFound = errors.New("AI model not found")

// ResolveModelRef finds the provider and the model a model ref names. A missing
// provider, or a model that is not one of the provider's ResolvedModels, is
// ErrModelNotFound; any other failure (the repository, a corrupt models column)
// is returned as it is.
func ResolveModelRef(ctx context.Context, ref extwire.ModelRef) (*ai_provider_entity.AIProvider, ai_provider_entity.ProviderModel, error) {
	p, err := ai_provider_repo.AIProvider().Find(ctx, ref.ProviderID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ai_provider_entity.ProviderModel{}, ErrModelNotFound
	}
	if err != nil {
		return nil, ai_provider_entity.ProviderModel{}, err
	}
	models, err := p.ResolvedModels()
	if err != nil {
		return nil, ai_provider_entity.ProviderModel{}, err
	}
	i := slices.IndexFunc(models, func(m ai_provider_entity.ProviderModel) bool { return m.ID == ref.Model })
	if i < 0 {
		return nil, ai_provider_entity.ProviderModel{}, ErrModelNotFound
	}
	return p, models[i], nil
}
