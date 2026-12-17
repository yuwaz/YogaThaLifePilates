const { sequelize, Studio } = require('../models');
const {
  isSupportedOnboardingStep,
  getNextOnboardingStep,
} = require('../models/studioMetadata');
const { validateOnboardingTransitionRequirements } = require('../services/onboardingRequirements');

function hasForbiddenStudioSelector(req) {
  const hasBodyStudioId = req.body && Object.prototype.hasOwnProperty.call(req.body, 'studioId');
  const hasQueryStudioId = req.query && Object.prototype.hasOwnProperty.call(req.query, 'studioId');
  const hasParamStudioId = req.params && Object.prototype.hasOwnProperty.call(req.params, 'studioId');
  const headers = req.headers || {};
  const hasHeaderStudioId = Object.prototype.hasOwnProperty.call(headers, 'studioid')
    || Object.prototype.hasOwnProperty.call(headers, 'studio-id')
    || Object.prototype.hasOwnProperty.call(headers, 'x-studio-id');

  return hasBodyStudioId || hasQueryStudioId || hasParamStudioId || hasHeaderStudioId;
}

function toOnboardingResponse(studio) {
  return {
    studioId: studio.id,
    onboardingCompleted: Boolean(studio.onboardingCompleted),
    onboardingStep: studio.onboardingStep,
  };
}

async function getScopedStudio(req, transaction) {
  const studioId = req.user && req.user.studioId;
  if (!Number.isInteger(studioId) || studioId <= 0) {
    return null;
  }

  const studio = await Studio.findOne({ where: { id: studioId }, transaction });
  return studio;
}

exports.getStudioOnboarding = async (req, res) => {
  try {
    const studio = await getScopedStudio(req);
    if (!studio) return res.status(404).json({ error: 'Not found' });
    return res.json(toOnboardingResponse(studio));
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
};

exports.updateStudioOnboarding = async (req, res) => {
  try {
    if (hasForbiddenStudioSelector(req)) {
      return res.status(400).json({ error: 'Invalid field types' });
    }

    if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'onboardingCompleted')) {
      return res.status(400).json({ error: 'Invalid field types' });
    }

    const hasStep = req.body && Object.prototype.hasOwnProperty.call(req.body, 'onboardingStep');
    if (!hasStep) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    if (typeof req.body.onboardingStep !== 'string') {
      return res.status(400).json({ error: 'Invalid field types' });
    }

    const requestedStep = req.body.onboardingStep.trim();
    if (!isSupportedOnboardingStep(requestedStep)) {
      return res.status(400).json({ error: 'Invalid field types' });
    }

    const result = await sequelize.transaction({ type: 'IMMEDIATE' }, async (transaction) => {
      const studio = await getScopedStudio(req, transaction);
      if (!studio) return { status: 404, body: { error: 'Not found' } };

      const currentStep = studio.onboardingStep;
      if (!isSupportedOnboardingStep(currentStep)) {
        return { status: 500, body: { error: 'Server error' } };
      }

      const isCurrentCompleted = currentStep === 'completed' || Boolean(studio.onboardingCompleted);
      if (isCurrentCompleted) {
        if (requestedStep !== 'completed') {
          return { status: 400, body: { error: 'Invalid field types' } };
        }
      } else if (requestedStep !== currentStep) {
        const nextStep = getNextOnboardingStep(currentStep);
        if (requestedStep !== nextStep) {
          return { status: 400, body: { error: 'Invalid field types' } };
        }

        const requirementResult = await validateOnboardingTransitionRequirements({
          studioId: studio.id,
          currentStep,
          requestedStep,
          transaction,
        });

        if (!requirementResult.ok) {
          return {
            status: 400,
            body: {
              error: 'Onboarding requirement not met',
              requiredStep: requirementResult.requiredStep,
              missingRequirement: requirementResult.missingRequirement,
            },
          };
        }
      }

      const completed = requestedStep === 'completed';
      if (currentStep === requestedStep && studio.onboardingCompleted === completed) {
        return { status: 200, body: toOnboardingResponse(studio) };
      }

      const [updated] = await Studio.update({
        onboardingStep: requestedStep,
        onboardingCompleted: completed,
      }, {
        where: {
          id: studio.id,
          onboardingStep: currentStep,
          onboardingCompleted: studio.onboardingCompleted,
        },
        transaction,
      });
      if (updated !== 1) {
        throw new Error('Onboarding state changed during transition');
      }

      return {
        status: 200,
        body: toOnboardingResponse({ id: studio.id, onboardingStep: requestedStep, onboardingCompleted: completed }),
      };
    });
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error('Onboarding update error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
};
