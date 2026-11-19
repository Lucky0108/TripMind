import { z } from 'zod';

const source = z.object({
  title: z.string(),
  url: z.string().min(1),
  snippet: z.string().optional(),
});
const activity = z.object({
  title: z.string(),
  description: z.string(),
  durationHours: z.number().min(0).max(24),
  estimatedCost: z.number().min(0).default(0),
  costBasis: z.string().default('Planning estimate'),
  travelDistanceKm: z.number().min(0).optional(),
  travelMinutes: z.number().min(0).optional(),
  practicalNotes: z.string().default(''),
  sources: z.array(source).default([]),
});
function isBlankActivity(value) {
  if (value == null) return true;
  if (typeof value !== 'object') return true;
  const title = typeof value.title === 'string' ? value.title.trim() : '';
  const description = typeof value.description === 'string' ? value.description.trim() : '';
  return !title && !description && value.durationHours == null;
}

// Models often send null/{} for open dayparts; treat those like omitted optional fields.
const optionalActivity = z.preprocess((value) => (isBlankActivity(value) ? undefined : value), activity.optional());
const optionalNotes = z.preprocess((value) => (value == null || value === '' ? undefined : value), z.string().optional());
const day = z.object({
  date: z.string(),
  location: z.string(),
  morning: optionalActivity,
  afternoon: optionalActivity,
  evening: optionalActivity,
  notes: optionalNotes,
});
const plan = z.object({
  title: z.string(),
  summary: z.string(),
  currency: z.string().length(3).default('USD'),
  days: z.array(day).min(1).max(60),
  sources: z.array(source).default([]),
});
const constraintsSchema = z.preprocess(
  (value) => (value == null ? {} : value),
  z.object({
    budget: z.number().optional(),
    currency: z.string().optional(),
    interests: z.union([z.array(z.string()), z.string()]).optional(),
    durationDays: z.number().optional(),
    pace: z.string().optional(),
    travellers: z.number().optional(),
  }).passthrough().default({}),
);

function asInterestList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(/[,;]/).map((part) => part.trim()).filter(Boolean);
  return [];
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function sanitizePlanSources(itinerary) {
  const cleanActivity = (activityValue) => {
    if (!activityValue) return activityValue;
    return {
      ...activityValue,
      sources: (activityValue.sources || []).filter((entry) => entry?.url && isHttpUrl(entry.url)),
    };
  };
  return {
    ...itinerary,
    sources: (itinerary.sources || []).filter((entry) => entry?.url && isHttpUrl(entry.url)),
    days: (itinerary.days || []).map((dayValue) => ({
      ...dayValue,
      morning: cleanActivity(dayValue.morning),
      afternoon: cleanActivity(dayValue.afternoon),
      evening: cleanActivity(dayValue.evening),
    })),
  };
}

export function evaluatePlan(itinerary, constraints = {}) {
  const issues = [];
  const days = itinerary?.days || [];
  const all = days.flatMap((d) => [d.morning, d.afternoon, d.evening].filter(Boolean));
  const total = all.reduce((sum, activityValue) => sum + (activityValue.estimatedCost || 0), 0);
  const interests = asInterestList(constraints.interests);
  const budget = Number(constraints.budget);
  if (budget > 0 && total > budget) {
    issues.push({
      type: 'budget',
      message: `Listed activity costs ${itinerary.currency || ''} ${total.toFixed(2)}, above the budget of ${constraints.currency || itinerary.currency || ''} ${budget.toFixed(2)}. Accommodation, food and transport must also be included in the full budget.`,
    });
  }
  const expected = Number(constraints.durationDays);
  if (expected && days.length !== expected) issues.push({ type: 'dates', message: `Plan has ${days.length} days; expected ${expected}.` });
  if (constraints.pace === 'relaxed' && days.some((d) => [d.morning, d.afternoon, d.evening].filter(Boolean).length > 2)) {
    issues.push({ type: 'pace', message: 'Relaxed pace requested; reduce daily activity load.' });
  }
  return {
    passed: issues.length === 0,
    issues,
    guidance: {
      interests,
      note: interests.length
        ? 'Interests are semantic planning guidance for the agent. Interpret them with search and itinerary choices; do not keyword-match them here.'
        : 'No explicit interests were provided.',
    },
    metrics: {
      days: days.length,
      listedActivityCosts: total,
      currency: itinerary.currency,
      activityCount: all.length,
    },
  };
}

export function registerItineraryTools(registry) {
  registry.register({
    name: 'create_itinerary',
    description: 'Create a structured day-by-day itinerary. Include sourced facts and label all costs as estimates unless a returned source states otherwise.',
    schema: plan,
    execute: async (args) => {
      const itinerary = sanitizePlanSources(args);
      return {
        itinerary,
        activityCount: itinerary.days.reduce((sum, dayValue) => sum + [dayValue.morning, dayValue.afternoon, dayValue.evening].filter(Boolean).length, 0),
        status: 'draft_for_evaluation',
      };
    },
  });
  registry.register({
    name: 'evaluate_itinerary',
    description: 'Deterministically check objective trip constraints: budget totals, duration/day count, and relaxed-pace activity load. Interests are returned as guidance only; interpret them yourself when researching and drafting the itinerary.',
    schema: z.object({
      itinerary: plan,
      constraints: constraintsSchema,
    }),
    execute: async (args) => evaluatePlan(sanitizePlanSources(args.itinerary), args.constraints || {}),
  });
  registry.register({
    name: 'revise_itinerary',
    description: 'Revise an existing itinerary in response to evaluation issues or user changes while preserving unrelated requirements. Always include feedback strings describing what to change.',
    schema: z.object({
      itinerary: plan,
      feedback: z.array(z.string()).default([]),
      changes: z.string().optional(),
    }),
    execute: async (args) => {
      const feedback = args.feedback?.length
        ? args.feedback
        : [args.changes || 'Revise the itinerary to address remaining evaluation issues.'];
      return {
        previous: sanitizePlanSources(args.itinerary),
        feedback,
        requestedChanges: args.changes || '',
        instruction: 'Revise the itinerary with create_itinerary next. Preserve requirements that do not conflict with feedback. For a relaxed pace, leave at least one morning/afternoon/evening slot open each day.',
      };
    },
  });
}
