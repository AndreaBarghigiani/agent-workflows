import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { probeRegularFile } from './regular_file.ts';

export const ANTIGRAVITY_SETUP = '.agents/antigravity-mcp.json';
export const ANTIGRAVITY_DESTINATION = '.agents/mcp_config.json';

/** Install/update advisory. The setup command validates prerequisites and conflicts. */
export function antigravitySetupNotice(root: string): string | null {
  if (probeRegularFile(join(root, ANTIGRAVITY_DESTINATION)).state !== 'absent') return null;
  if (existsSync(join(root, ANTIGRAVITY_SETUP))) {
    return 'Antigravity project registration is missing; run the opted-in setup_antigravity_mcp command.';
  }
  const requirements = join(root, '.agents/mcp-requirements.json');
  const probe = probeRegularFile(requirements);
  if (probe.state === 'unusual') {
    return `.agents/mcp-requirements.json is ${probe.description}; MCP requirements were not inspected.`;
  }
  if (probe.state === 'error') {
    return '.agents/mcp-requirements.json could not be inspected; MCP requirements were not inspected.';
  }
  if (probe.state !== 'file') return null;
  try {
    const declaration = JSON.parse(
      readFileSync(requirements, 'utf8'),
    );
    if (declaration?.version === 1 && Array.isArray(declaration.services) &&
        declaration.services.length > 0) {
      return 'MCP services are declared, but .agents/mcp_config.json is absent. For Antigravity worktrees, see the opt-in setup in docs/t3-checkout-readiness.md.';
    }
  } catch {
    // An absent or invalid declaration provides no indication of project intent.
  }
  return null;
}
