/**
 * Read-only detection of MCP client harnesses installed on this machine.
 *
 * The module probes only the filesystem state described by its caller's
 * root, platform, environment and home inputs. It never writes, spawns a
 * subprocess, opens a socket or mutates `process.env`; import has no side
 * effects. Emitted reports are redacted: project paths stay repo-relative,
 * user paths use `~` or the environment-variable name that configured them,
 * executable hits use standard OS binary directories literally, `<project>/...`
 * when inside a checkout that does not equal or enclose `$HOME` or `/`,
 * `~/bin`/`~/.local/bin` or `~/.../<command>` beneath `$HOME`, and
 * `<PATH>/<command>` elsewhere; T3 Antigravity instance hashes are replaced by
 * stable `<instance>` placeholders.
 */
import {
  accessSync,
  constants,
  readdirSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pyJson } from './lib/pyjson.ts';
import { ANTIGRAVITY_DESTINATION } from './lib/antigravity_setup.ts';

export const HARNESS_REPORT_KIND = 'harness-detection';
export const HARNESS_REPORT_VERSION = 1;
export const KNOWN_PLATFORMS = ['linux', 'darwin'] as const;
export const SUPPORTED_HARNESS_IDS = [
  'claude',
  'codex',
  'opencode',
  'antigravity',
] as const;
export const UNSUPPORTED_HARNESS_IDS = [
  'cursor',
  'devin',
  'grok',
  'jetbrains',
  'zed',
] as const;

export type SupportStatus = 'supported' | 'unsupported' | 'unknown-inspection';
export type PresenceStatus = 'detected' | 'absent' | 'unknown-inspection';
export type TranslatorSupport = 'supported' | 'unsupported';
export interface ConfigLocation {
  path: string;
  kind: 'file' | 'directory';
  exists: boolean;
}
export interface ExecutableReport {
  candidates: string[];
  found: boolean | null;
  command: string | null;
  path: string | null;
}
export interface HarnessReport {
  id: string;
  name: string;
  support: SupportStatus;
  presence: PresenceStatus;
  mcp_translator: TranslatorSupport;
  checkout_config_verified: boolean;
  executable: ExecutableReport;
  config_locations: {
    project: ConfigLocation[];
    user: ConfigLocation[];
  };
  notes: string[];
}
export interface HarnessDetectionReport {
  kind: 'harness-detection';
  version: 1;
  platform: { id: string; status: 'known' | 'unknown-inspection' };
  harnesses: HarnessReport[];
  probed_unsupported: string[];
  notes: string[];
}
export interface DetectHarnessesOptions {
  root?: string;
  platform?: string;
  env?: Record<string, string | undefined>;
  home?: string;
}

interface ProbeContext {
  root: string;
  platform: string;
  env: Record<string, string | undefined>;
  home: string;
}

interface HarnessDefinition {
  id: string;
  name: string;
  executableCandidates: string[];
  mcpTranslator: TranslatorSupport;
  checkoutConfigVerified: boolean;
  note: string | null;
  projectLocations(context: ProbeContext): ConfigLocation[];
  userLocations(context: ProbeContext): ConfigLocation[];
}

const STANDARD_BIN_DIRS = new Set([
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
]);

const STANDARD_HOME_BIN_DIRS = new Set(['bin', '.local/bin']);

function nonEmpty(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

/** `child` is `parent` itself or beneath it, with a path-component boundary. */
function insidePath(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function slashPath(path: string): string {
  return path.split(sep).join('/');
}

function redactExecutablePath(
  fullPath: string,
  command: string,
  context: ProbeContext,
): string {
  const normalized = resolve(fullPath);
  const dir = dirname(normalized);
  if (STANDARD_BIN_DIRS.has(dir)) return `${dir}/${command}`;
  const home = resolve(context.home);
  const root = resolve(context.root);
  const isFsRoot = dirname(root) === root;
  // Treat a root equal to or enclosing $HOME (or `/`) as non-checkout scope
  // so arbitrary home or system PATH directories never leak as `<project>/...`.
  const inRoot =
    !isFsRoot && !insidePath(home, root) && insidePath(normalized, root);
  if (inRoot) {
    const rel = relative(root, normalized);
    return rel === '' ? '<project>' : `<project>/${slashPath(rel)}`;
  }
  if (insidePath(normalized, home)) {
    const relDir = slashPath(relative(home, dir));
    if (STANDARD_HOME_BIN_DIRS.has(relDir)) {
      return `~/${relDir}/${command}`;
    }
    return `~/.../${command}`;
  }
  return `<PATH>/${command}`;
}

/** Pure PATH lookup: regular executable files only, no command execution. */
function findExecutable(
  candidates: readonly string[],
  context: ProbeContext,
): ExecutableReport {
  const pathValue = context.env.PATH ?? '';
  const directories = pathValue.split(':').filter((part) => part.length > 0);
  for (const candidate of candidates) {
    for (const directory of directories) {
      const fullPath = join(resolve(directory), candidate);
      try {
        if (!statSync(fullPath).isFile()) continue;
        accessSync(fullPath, constants.X_OK);
        return {
          candidates: [...candidates],
          found: true,
          command: candidate,
          path: redactExecutablePath(fullPath, candidate, context),
        };
      } catch {
        // Missing, non-executable and unreadable candidates are absent.
      }
    }
  }
  return {
    candidates: [...candidates],
    found: false,
    command: null,
    path: null,
  };
}

function location(
  displayPath: string,
  actualPath: string,
  kind: 'file' | 'directory',
): ConfigLocation {
  let exists = false;
  try {
    const stat = statSync(actualPath);
    exists = kind === 'file' ? stat.isFile() : stat.isDirectory();
  } catch {
    // ENOENT/ENOTDIR, permission and dangling-link failures all mean the
    // expected kind was not inspectable as present.
  }
  return { path: displayPath, kind, exists };
}

function projectLocation(
  context: ProbeContext,
  path: string,
  kind: 'file' | 'directory',
): ConfigLocation {
  return location(path, join(context.root, path), kind);
}

function homeLocation(
  context: ProbeContext,
  displayPath: string,
  relativeHomePath: string,
  kind: 'file' | 'directory',
): ConfigLocation {
  return location(displayPath, join(context.home, relativeHomePath), kind);
}

function xdgBase(context: ProbeContext): { display: string; actual: string } {
  const configured = context.env.XDG_CONFIG_HOME;
  if (nonEmpty(configured)) {
    return { display: '$XDG_CONFIG_HOME', actual: resolve(configured) };
  }
  return { display: '~/.config', actual: join(context.home, '.config') };
}

function xdgLocation(
  context: ProbeContext,
  suffix: string,
  kind: 'file' | 'directory',
): ConfigLocation {
  const base = xdgBase(context);
  return location(
    `${base.display}/${suffix}`,
    join(base.actual, ...suffix.split('/')),
    kind,
  );
}

function envLocation(
  variable: string,
  value: string,
  suffix: string | null,
  kind: 'file' | 'directory',
): ConfigLocation {
  const display = suffix === null ? `$${variable}` : `$${variable}/${suffix}`;
  const actual = suffix === null
    ? resolve(value)
    : join(resolve(value), ...suffix.split('/'));
  return location(display, actual, kind);
}

function antigravityT3Locations(context: ProbeContext): {
  locations: ConfigLocation[];
  notes: string[];
} {
  const baseDisplay = '~/.t3/userdata/providers/antigravity';
  const baseActual = join(
    context.home,
    '.t3',
    'userdata',
    'providers',
    'antigravity',
  );
  let names: string[] = [];
  try {
    names = readdirSync(baseActual)
      .filter((name) => {
        try {
          return statSync(join(baseActual, name)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      const reason = code === 'EACCES' || code === 'EPERM'
        ? 'permission denied'
        : 'inspection failed';
      return {
        // An unreadable instance list is no positive instance evidence; the
        // redacted note carries the inspection failure.
        locations: [{ path: baseDisplay, kind: 'directory', exists: false }],
        notes: [`Unable to inspect ${baseDisplay}: ${reason}.`],
      };
    }
  }
  if (names.length === 0) {
    return {
      // The instance-bearing provider directory is the detection evidence;
      // without an instance subdirectory no usable T3 user location exists.
      locations: [{ path: baseDisplay, kind: 'directory', exists: false }],
      notes: [],
    };
  }
  const locations: ConfigLocation[] = [];
  for (const [index, name] of names.entries()) {
    const redacted = names.length === 1 ? '<instance>' : `<instance-${index + 1}>`;
    const instanceActual = join(baseActual, name);
    const instanceDisplay = `${baseDisplay}/${redacted}`;
    locations.push(
      location(
        `${instanceDisplay}/config/mcp_config.json`,
        join(instanceActual, 'config', 'mcp_config.json'),
        'file',
      ),
      location(
        `${instanceDisplay}/antigravity-acp`,
        join(instanceActual, 'antigravity-acp'),
        'directory',
      ),
    );
  }
  return { locations, notes: [] };
}

function supportedProjectLocations(
  context: ProbeContext,
  paths: readonly string[],
): ConfigLocation[] {
  return paths.map((path) => projectLocation(context, path, 'file'));
}

function claudeUserLocations(context: ProbeContext): ConfigLocation[] {
  const locations = [
    homeLocation(context, '~/.claude.json', '.claude.json', 'file'),
  ];
  const configured = context.env.CLAUDE_CONFIG_DIR;
  if (nonEmpty(configured)) {
    locations.push(
      envLocation('CLAUDE_CONFIG_DIR', configured, '.claude.json', 'file'),
      envLocation('CLAUDE_CONFIG_DIR', configured, 'settings.json', 'file'),
    );
  } else {
    locations.push(
      homeLocation(
        context,
        '~/.claude/settings.json',
        join('.claude', 'settings.json'),
        'file',
      ),
    );
  }
  return locations;
}

function codexUserLocations(context: ProbeContext): ConfigLocation[] {
  const configured = context.env.CODEX_HOME;
  if (nonEmpty(configured)) {
    return [envLocation('CODEX_HOME', configured, 'config.toml', 'file')];
  }
  return [
    homeLocation(
      context,
      '~/.codex/config.toml',
      join('.codex', 'config.toml'),
      'file',
    ),
  ];
}

function opencodeUserLocations(context: ProbeContext): ConfigLocation[] {
  const locations = [
    xdgLocation(context, 'opencode/opencode.json', 'file'),
    xdgLocation(context, 'opencode/opencode.jsonc', 'file'),
  ];
  const configured = context.env.OPENCODE_CONFIG;
  if (nonEmpty(configured)) {
    locations.push(envLocation('OPENCODE_CONFIG', configured, null, 'file'));
  }
  return locations;
}

function antigravityUserLocations(
  context: ProbeContext,
): { locations: ConfigLocation[]; notes: string[] } {
  const t3 = antigravityT3Locations(context);
  return {
    locations: [
      ...t3.locations,
      homeLocation(
        context,
        '~/.gemini/antigravity/mcp_config.json',
        join('.gemini', 'antigravity', 'mcp_config.json'),
        'file',
      ),
    ],
    notes: t3.notes,
  };
}

function devinUserLocations(context: ProbeContext): ConfigLocation[] {
  const locations = [
    homeLocation(context, '~/.devin', '.devin', 'directory'),
    xdgLocation(context, 'devin', 'directory'),
    xdgLocation(context, 'devin/config.json', 'file'),
    xdgLocation(context, 'devin/mcp_config.json', 'file'),
    homeLocation(context, '~/.claude.json', '.claude.json', 'file'),
    homeLocation(
      context,
      '~/.claude/settings.json',
      join('.claude', 'settings.json'),
      'file',
    ),
    homeLocation(
      context,
      '~/.claude/settings.local.json',
      join('.claude', 'settings.local.json'),
      'file',
    ),
    homeLocation(
      context,
      '~/.claude/mcp_servers.json',
      join('.claude', 'mcp_servers.json'),
      'file',
    ),
    homeLocation(
      context,
      '~/.codeium/windsurf/mcp_config.json',
      join('.codeium', 'windsurf', 'mcp_config.json'),
      'file',
    ),
    homeLocation(
      context,
      '~/.codeium/windsurf-next/mcp_config.json',
      join('.codeium', 'windsurf-next', 'mcp_config.json'),
      'file',
    ),
    homeLocation(
      context,
      '~/.codeium/windsurf-insiders/mcp_config.json',
      join('.codeium', 'windsurf-insiders', 'mcp_config.json'),
      'file',
    ),
    homeLocation(
      context,
      '~/.config/opencode/opencode.json',
      join('.config', 'opencode', 'opencode.json'),
      'file',
    ),
    homeLocation(
      context,
      '~/.config/zed/settings.json',
      join('.config', 'zed', 'settings.json'),
      'file',
    ),
    homeLocation(
      context,
      '~/.windsurf/acp/registry.json',
      join('.windsurf', 'acp', 'registry.json'),
      'file',
    ),
    homeLocation(
      context,
      '~/.windsurf-next/acp/registry.json',
      join('.windsurf-next', 'acp', 'registry.json'),
      'file',
    ),
    homeLocation(
      context,
      '~/.t3/userdata/providers/acpRegistry_devin',
      join('.t3', 'userdata', 'providers', 'acpRegistry_devin'),
      'directory',
    ),
  ];
  if (context.platform === 'darwin') {
    locations.push(
      homeLocation(
        context,
        '~/Library/Application Support/Devin',
        join('Library', 'Application Support', 'Devin'),
        'directory',
      ),
    );
  }
  return locations;
}

function grokUserLocations(context: ProbeContext): ConfigLocation[] {
  const locations = [
    homeLocation(context, '~/.grok', '.grok', 'directory'),
    xdgLocation(context, 'grok', 'directory'),
    homeLocation(
      context,
      '~/.t3/userdata/providers/grok',
      join('.t3', 'userdata', 'providers', 'grok'),
      'directory',
    ),
  ];
  if (context.platform === 'darwin') {
    locations.push(
      homeLocation(
        context,
        '~/Library/Application Support/Grok',
        join('Library', 'Application Support', 'Grok'),
        'directory',
      ),
    );
  }
  return locations;
}

function cursorUserLocations(context: ProbeContext): ConfigLocation[] {
  const locations = [
    homeLocation(
      context,
      '~/.cursor/mcp.json',
      join('.cursor', 'mcp.json'),
      'file',
    ),
  ];
  if (context.platform === 'darwin') {
    locations.push(
      homeLocation(
        context,
        '~/Library/Application Support/Cursor/User/settings.json',
        join('Library', 'Application Support', 'Cursor', 'User', 'settings.json'),
        'file',
      ),
    );
  } else {
    locations.push(xdgLocation(context, 'Cursor/User/settings.json', 'file'));
  }
  return locations;
}

function jetbrainsUserLocations(context: ProbeContext): ConfigLocation[] {
  if (context.platform === 'darwin') {
    return [
      homeLocation(
        context,
        '~/Library/Application Support/JetBrains',
        join('Library', 'Application Support', 'JetBrains'),
        'directory',
      ),
    ];
  }
  return [xdgLocation(context, 'JetBrains', 'directory')];
}

const SUPPORTED_DEFINITIONS: Record<string, HarnessDefinition> = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    executableCandidates: ['claude'],
    mcpTranslator: 'supported',
    checkoutConfigVerified: true,
    note: null,
    projectLocations: (context) =>
      supportedProjectLocations(context, [
        '.mcp.json',
        '.claude/settings.local.json',
        '.claude/settings.json',
      ]),
    userLocations: claudeUserLocations,
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    executableCandidates: ['codex'],
    mcpTranslator: 'supported',
    checkoutConfigVerified: true,
    note: null,
    projectLocations: (context) =>
      supportedProjectLocations(context, ['.codex/config.toml']),
    userLocations: codexUserLocations,
  },
  opencode: {
    id: 'opencode',
    name: 'OpenCode',
    executableCandidates: ['opencode'],
    mcpTranslator: 'supported',
    checkoutConfigVerified: true,
    note: null,
    projectLocations: (context) =>
      supportedProjectLocations(context, [
        'opencode.json',
        'opencode.jsonc',
        '.opencode/opencode.json',
        '.opencode/opencode.jsonc',
      ]),
    userLocations: opencodeUserLocations,
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    executableCandidates: ['agy'],
    mcpTranslator: 'supported',
    checkoutConfigVerified: true,
    note: null,
    projectLocations: (context) => [
      projectLocation(context, ANTIGRAVITY_DESTINATION, 'file'),
    ],
    userLocations: (context) => antigravityUserLocations(context).locations,
  },
};

const UNSUPPORTED_DEFINITIONS: Record<string, HarnessDefinition> = {
  cursor: {
    id: 'cursor',
    name: 'Cursor',
    executableCandidates: ['cursor'],
    mcpTranslator: 'unsupported',
    checkoutConfigVerified: false,
    note: 'No supported MCP translator in this toolkit.',
    projectLocations: (context) => [
      projectLocation(context, '.cursor/mcp.json', 'file'),
    ],
    userLocations: cursorUserLocations,
  },
  devin: {
    id: 'devin',
    name: 'Devin',
    executableCandidates: ['devin'],
    mcpTranslator: 'unsupported',
    checkoutConfigVerified: false,
    note: 'No supported MCP translator in this toolkit. Project locations include observed Devin files and observed import paths; OpenCode import was observed only for the legacy shape. User MCP locations are documented, not tested. Shared files are not Devin installation evidence.',
    projectLocations: (context) => [
      projectLocation(context, '.devin/mcp_config.json', 'file'),
      projectLocation(context, '.devin/mcp_config.local.json', 'file'),
      projectLocation(context, '.devin/config.json', 'file'),
      projectLocation(context, '.devin/config.local.json', 'file'),
      projectLocation(context, '.mcp.json', 'file'),
      projectLocation(context, '.cursor/mcp.json', 'file'),
      projectLocation(context, '.claude/settings.json', 'file'),
      projectLocation(context, '.claude/settings.local.json', 'file'),
      projectLocation(context, 'opencode.json', 'file'),
      projectLocation(context, '.zed/settings.json', 'file'),
    ],
    userLocations: devinUserLocations,
  },
  grok: {
    id: 'grok',
    name: 'Grok',
    executableCandidates: ['grok'],
    mcpTranslator: 'unsupported',
    checkoutConfigVerified: false,
    note: 'No supported MCP translator or verified checkout MCP configuration path in this toolkit; standalone user config paths remain unverified.',
    projectLocations: () => [],
    userLocations: grokUserLocations,
  },
  jetbrains: {
    id: 'jetbrains',
    name: 'JetBrains',
    executableCandidates: [
      'idea',
      'webstorm',
      'pycharm',
      'goland',
      'rustrover',
      'phpstorm',
      'rubymine',
      'clion',
      'rider',
      'datagrip',
      'fleet',
    ],
    mcpTranslator: 'unsupported',
    checkoutConfigVerified: false,
    note: 'No supported MCP translator in this toolkit.',
    // `.idea/` is project metadata, not evidence of a machine installation.
    projectLocations: () => [],
    userLocations: jetbrainsUserLocations,
  },
  zed: {
    id: 'zed',
    name: 'Zed',
    executableCandidates: ['zed', 'zeditor'],
    mcpTranslator: 'unsupported',
    checkoutConfigVerified: false,
    note: 'No supported MCP translator in this toolkit.',
    projectLocations: (context) => [
      projectLocation(context, '.zed/settings.json', 'file'),
    ],
    userLocations: (context) => [
      xdgLocation(context, 'zed/settings.json', 'file'),
    ],
  },
};

function devinInstallationEvidence(
  entry: ConfigLocation,
  scope: 'project' | 'user',
): boolean {
  if (!entry.exists) return false;
  if (scope === 'project') {
    return (
      entry.path === '.devin/mcp_config.json' ||
      entry.path === '.devin/mcp_config.local.json' ||
      entry.path === '.devin/config.json' ||
      entry.path === '.devin/config.local.json'
    );
  }
  return (
    entry.path === '~/.devin' ||
    entry.path === '~/.config/devin' ||
    entry.path === '$XDG_CONFIG_HOME/devin' ||
    entry.path === '~/.config/devin/config.json' ||
    entry.path === '$XDG_CONFIG_HOME/devin/config.json' ||
    entry.path === '~/.config/devin/mcp_config.json' ||
    entry.path === '$XDG_CONFIG_HOME/devin/mcp_config.json' ||
    entry.path === '~/.windsurf/acp/registry.json' ||
    entry.path === '~/.windsurf-next/acp/registry.json' ||
    entry.path === '~/.t3/userdata/providers/acpRegistry_devin' ||
    entry.path === '~/Library/Application Support/Devin'
  );
}

function installationEvidence(
  harnessId: string,
  entry: ConfigLocation,
  scope: 'project' | 'user',
): boolean {
  if (harnessId === 'devin') return devinInstallationEvidence(entry, scope);
  return entry.exists;
}

function detected(report: HarnessReport): boolean {
  return (
    report.executable.found === true ||
    report.config_locations.project.some((entry) =>
      installationEvidence(report.id, entry, 'project')
    ) ||
    report.config_locations.user.some((entry) =>
      installationEvidence(report.id, entry, 'user')
    )
  );
}

function probeHarness(
  definition: HarnessDefinition,
  context: ProbeContext,
  support: 'supported' | 'unsupported',
): HarnessReport {
  const antigravityUser = definition.id === 'antigravity'
    ? antigravityUserLocations(context)
    : null;
  const report: HarnessReport = {
    id: definition.id,
    name: definition.name,
    support,
    presence: 'absent',
    mcp_translator: definition.mcpTranslator,
    checkout_config_verified: definition.checkoutConfigVerified,
    executable: findExecutable(definition.executableCandidates, context),
    config_locations: {
      project: definition.projectLocations(context),
      user: antigravityUser?.locations ?? definition.userLocations(context),
    },
    notes: [...(antigravityUser?.notes ?? [])],
  };
  report.presence = detected(report) ? 'detected' : 'absent';
  if (report.presence === 'detected' && definition.note !== null) {
    report.notes.push(definition.note);
  }
  return report;
}

function unknownPlatformHarness(
  definition: HarnessDefinition,
  platform: string,
): HarnessReport {
  return {
    id: definition.id,
    name: definition.name,
    support: 'unknown-inspection',
    presence: 'unknown-inspection',
    mcp_translator: definition.mcpTranslator,
    checkout_config_verified: definition.checkoutConfigVerified,
    executable: {
      candidates: [...definition.executableCandidates],
      found: null,
      command: null,
      path: null,
    },
    config_locations: { project: [], user: [] },
    notes: [
      `Platform '${platform}' is outside the supported inspection table; no executable or configuration inspection was performed.`,
    ],
  };
}

/** Probe installed harnesses and return the redacted, versioned report. */
export function detectHarnesses(
  options: DetectHarnessesOptions = {},
): HarnessDetectionReport {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ??
    (nonEmpty(env.HOME) ? env.HOME : homedir());
  const root = resolve(options.root ?? '.');
  const context: ProbeContext = { root, platform, env, home };

  if (!KNOWN_PLATFORMS.includes(platform as 'linux' | 'darwin')) {
    return {
      kind: HARNESS_REPORT_KIND,
      version: HARNESS_REPORT_VERSION,
      platform: { id: platform, status: 'unknown-inspection' },
      harnesses: SUPPORTED_HARNESS_IDS.map((id) =>
        unknownPlatformHarness(SUPPORTED_DEFINITIONS[id], platform)
      ),
      probed_unsupported: [],
      notes: [
        `Platform '${platform}' is outside the supported inspection table (linux, darwin); harnesses are reported as unknown-inspection rather than absent.`,
      ],
    };
  }

  const harnesses = SUPPORTED_HARNESS_IDS.map((id) =>
    probeHarness(SUPPORTED_DEFINITIONS[id], context, 'supported')
  );
  const unsupported = UNSUPPORTED_HARNESS_IDS.map((id) =>
    probeHarness(UNSUPPORTED_DEFINITIONS[id], context, 'unsupported')
  ).filter((report) => report.presence === 'detected');
  harnesses.push(...unsupported);
  return {
    kind: HARNESS_REPORT_KIND,
    version: HARNESS_REPORT_VERSION,
    platform: { id: platform, status: 'known' },
    harnesses,
    probed_unsupported: [...UNSUPPORTED_HARNESS_IDS],
    notes: [],
  };
}

function presentText(exists: boolean): string {
  return exists ? 'present' : 'absent';
}

/** Deterministic human-readable rendering of the already-redacted report. */
export function formatHarnessSummary(report: HarnessDetectionReport): string {
  const lines = [
    `Harness detection report v${report.version}`,
    `Platform: ${report.platform.id} (${report.platform.status})`,
    '',
    'Harnesses:',
  ];
  for (const harness of report.harnesses) {
    lines.push(
      `  ${harness.id} (${harness.name}): ${harness.presence}; support ${harness.support}; MCP translator ${harness.mcp_translator}`,
    );
    if (harness.executable.found === true) {
      lines.push(
        `    executable: ${harness.executable.command} at ${harness.executable.path}`,
      );
    } else if (harness.executable.found === false) {
      lines.push(
        `    executable: not found (candidates: ${harness.executable.candidates.join(', ')})`,
      );
    } else {
      lines.push(
        `    executable: not inspected (candidates: ${harness.executable.candidates.join(', ')})`,
      );
    }
    lines.push('    project configuration:');
    if (harness.config_locations.project.length === 0) {
      lines.push('      none probed');
    }
    for (const entry of harness.config_locations.project) {
      lines.push(`      ${entry.path} (${entry.kind}): ${presentText(entry.exists)}`);
    }
    lines.push('    user configuration:');
    if (harness.config_locations.user.length === 0) {
      lines.push('      none probed');
    }
    for (const entry of harness.config_locations.user) {
      lines.push(`      ${entry.path} (${entry.kind}): ${presentText(entry.exists)}`);
    }
    for (const note of harness.notes) lines.push(`    note: ${note}`);
  }
  lines.push(
    '',
    `Probed unsupported harnesses: ${report.probed_unsupported.length ? report.probed_unsupported.join(', ') : 'none'}`,
  );
  if (report.notes.length) {
    lines.push('', 'Notes:');
    for (const note of report.notes) lines.push(`  ${note}`);
  }
  return `${lines.join('\n')}\n`;
}

const HARNESS_DETECT_USAGE =
  'usage: harness_detect.ts [-h] [--root ROOT] [--format {json,summary}]\n';
const HARNESS_DETECT_HELP =
  `${HARNESS_DETECT_USAGE}\n` +
  'Probe installed MCP client harnesses read-only and print a redacted report.\n\n' +
  'options:\n' +
  '  -h, --help              show this help message and exit\n' +
  '  --root ROOT             project checkout root (default: .)\n' +
  '  --format {json,summary} output format (default: json)\n';

function cliError(message: string): number {
  process.stderr.write(
    `${HARNESS_DETECT_USAGE}harness_detect.ts: error: ${message}\n`,
  );
  return 2;
}

/** Standalone read-only CLI; exit 0 on success and 2 on usage errors. */
export function main(argv: string[] = process.argv.slice(2)): number {
  let root = '.';
  let format = 'json';
  let index = 0;
  while (index < argv.length) {
    let arg = argv[index];
    index += 1;
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(HARNESS_DETECT_HELP);
      return 0;
    }
    let value: string | undefined;
    if (arg === '--root' || arg === '--format') {
      value = argv[index];
      if (value === undefined) {
        return cliError(`argument ${arg}: expected one argument`);
      }
      index += 1;
    } else if (arg.startsWith('--root=')) {
      value = arg.slice('--root='.length);
      arg = '--root';
    } else if (arg.startsWith('--format=')) {
      value = arg.slice('--format='.length);
      arg = '--format';
    } else {
      return cliError(`unrecognized arguments: ${arg}`);
    }
    if (arg === '--root') root = value;
    else format = value;
  }
  if (format !== 'json' && format !== 'summary') {
    return cliError(
      `argument --format: invalid choice: '${format}' (choose from json, summary)`,
    );
  }
  const report = detectHarnesses({ root });
  if (format === 'json') process.stdout.write(`${pyJson(report, 2)}\n`);
  else process.stdout.write(formatHarnessSummary(report));
  return 0;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  process.exitCode = main();
}
