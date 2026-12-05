import type { ActorId, PrincipalId, Result } from '@canopy/graph';
import { asActorId, asPrincipalId, ok } from '@canopy/graph';
import type { GraphAccessError } from '@canopy/graph-access';
import type { PolicyRule, SysGraphManager } from './sysgraph';

export interface Principal {
  readonly principalId: PrincipalId;
  readonly actorId: ActorId;
  readonly actorKind: 'user' | 'agent' | 'plugin' | 'system';
  readonly roles: readonly string[];
  readonly token?: string | undefined;
}

export interface PolicyDecision {
  readonly decision: 'permit' | 'forbid';
  readonly matchedRuleIds: readonly string[];
  readonly reason?: string | undefined;
}

export type AuthorizationPort = (
  principal: Principal,
  action: string,
  resource: string,
  condition?: Readonly<Record<string, unknown>>,
) => Promise<Result<PolicyDecision, GraphAccessError>>;

const matchesPattern = (pattern: string, value: string): boolean => {
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) {
    return value.startsWith(pattern.slice(0, -1));
  }
  return pattern === value;
};

const matchesPrincipal = (rulePrincipal: string, principal: Principal): boolean => {
  if (rulePrincipal === '*' || rulePrincipal === principal.principalId) return true;
  if (rulePrincipal.startsWith('role:')) {
    const requiredRole = rulePrincipal.slice('role:'.length);
    return principal.roles.includes(requiredRole);
  }
  return false;
};

const matchesCondition = (
  ruleCondition: Readonly<Record<string, unknown>> | undefined,
  requestCondition: Readonly<Record<string, unknown>> | undefined,
): boolean => {
  if (ruleCondition === undefined) return true;
  if (requestCondition === undefined) return false;
  return Object.entries(ruleCondition).every(
    ([key, expected]) => requestCondition[key] === expected,
  );
};

const ruleMatches = (
  rule: PolicyRule,
  principal: Principal,
  action: string,
  resource: string,
  condition: Readonly<Record<string, unknown>> | undefined,
): boolean =>
  matchesPrincipal(rule.principal, principal) &&
  matchesPattern(rule.action, action) &&
  matchesPattern(rule.resource, resource) &&
  matchesCondition(rule.condition, condition);

export const evaluatePolicyRules = (
  rules: readonly PolicyRule[],
  principal: Principal,
  action: string,
  resource: string,
  condition?: Readonly<Record<string, unknown>>,
): PolicyDecision => {
  const matched = rules.filter((rule) => ruleMatches(rule, principal, action, resource, condition));
  const forbids = matched.filter((rule) => rule.effect === 'forbid');
  if (forbids.length > 0) {
    return {
      decision: 'forbid',
      matchedRuleIds: forbids.map((rule) => rule.ruleId),
      reason: `Explicitly forbidden by policy: ${forbids.map((rule) => rule.ruleId).join(', ')}`,
    };
  }
  const permits = matched.filter((rule) => rule.effect === 'permit');
  if (permits.length > 0) {
    return {
      decision: 'permit',
      matchedRuleIds: permits.map((rule) => rule.ruleId),
    };
  }
  return {
    decision: 'forbid',
    matchedRuleIds: [],
    reason: `Default deny: no permit policy matched (${principal.principalId}, ${action}, ${resource})`,
  };
};

export const createSysGraphAuthorizationPort =
  (sysGraph: SysGraphManager): AuthorizationPort =>
  async (principal, action, resource, condition) =>
    ok(evaluatePolicyRules(sysGraph.listPolicyRules(), principal, action, resource, condition));

export const extractPrincipalFromRequest = async (
  request: Request,
  resolvePrincipal?: (request_: Request) => Promise<Principal | undefined> | Principal | undefined,
): Promise<Principal> => {
  if (resolvePrincipal) {
    const custom = await resolvePrincipal(request);
    if (custom) return custom;
  }

  const authHeader = request.headers.get('authorization');
  const bearerToken =
    authHeader && authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice('bearer '.length).trim()
      : undefined;
  const principalHeader = request.headers.get('x-canopy-principal')?.trim();
  const actorHeader = request.headers.get('x-canopy-actor')?.trim();
  const rolesHeader = request.headers.get('x-canopy-roles');
  const roles = rolesHeader
    ? rolesHeader
        .split(',')
        .map((role) => role.trim())
        .filter((role) => role.length > 0)
    : [];

  const principalId = asPrincipalId(
    principalHeader && principalHeader.length > 0 ? principalHeader : 'principal:anonymous',
  );
  const actorId = asActorId(actorHeader && actorHeader.length > 0 ? actorHeader : principalId);

  return {
    principalId,
    actorId,
    actorKind: 'user',
    roles,
    ...(bearerToken !== undefined && { token: bearerToken }),
  };
};
