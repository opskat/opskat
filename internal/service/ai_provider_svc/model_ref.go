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

// ResolveModelRef finds the provider a model ref names, checking that the model it
// names is one of the provider's ResolvedModels. A missing provider or model is
// ErrModelNotFound; any other failure (the repository, a
// corrupt models column) is returned as it is.
func ResolveModelRef(ctx context.Context, ref extwire.ModelRef) (*ai_provider_entity.AIProvider, error) {
	p, err := ai_provider_repo.AIProvider().Find(ctx, ref.ProviderID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrModelNotFound
	}
	if err != nil {
		return nil, err
	}
	models, err := p.ResolvedModels()
	if err != nil {
		return nil, err
	}
	if !slices.ContainsFunc(models, func(m ai_provider_entity.ProviderModel) bool { return m.ID == ref.Model }) {
		return nil, ErrModelNotFound
	}
	return p, nil
}
