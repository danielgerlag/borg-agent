export function distributionPlugins(desktopPackagePath: string): readonly {
  readonly id: string;
  readonly name: string;
  readonly main: string;
  readonly ui: string | undefined;
  readonly manifestPath: string;
  readonly packageJson: {
    readonly main?: string;
    readonly exports?: Record<string, unknown>;
  };
}[];
