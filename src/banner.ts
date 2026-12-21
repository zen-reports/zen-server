import pkg from '../package.json' with { type: 'json' };

/** Current package version read from `package.json`. */
export const SERVER_VERSION: string = pkg.version;

/** Runtime metadata displayed alongside the startup banner. */
export interface BannerInfo {
  version: string;
  port: number;
  storageProvider: string;
  env: string;
}

const ASCII_LOGO = [
  ' _____ _____ _   _     ____  _____ ______     _______ ____',
  '|__  /| ____| \\ | |   / ___|| ____|  _ \\ \\   / / ____|  _ \\',
  '  / / |  _| |  \\| |   \\___ \\|  _| | |_) \\ \\ / /|  _| | |_) |',
  ' / /_ | |___| |\\  |    ___) | |___|  _ < \\ V / | |___|  _ <',
  '/____||_____|_| \\_|   |____/|_____|_| \\_\\ \\_/  |_____|_| \\_\\',
].join('\n');

/**
 * Formats the interactive ASCII startup banner with runtime metadata.
 *
 * @param info - Version, port, storage provider, and environment name.
 * @returns Multi-line banner string ready for stdout.
 */
export function formatStartupBanner(info: BannerInfo): string {
  const meta = `v${info.version} · Port: ${info.port} · Storage: ${info.storageProvider} · Mode: ${info.env}`;
  return `${ASCII_LOGO}\n\n${meta}\n`;
}
