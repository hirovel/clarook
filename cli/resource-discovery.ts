export type ResourceDiagnostic = {
  kind: "skill" | "template" | "extension" | "system";
  path: string;
  message: string;
  collision?: {
    name: string;
    winnerPath: string;
    loserPath: string;
    winnerSource?: string;
    loserSource?: string;
  };
};

export type ResourceDiscovery<T> = {
  items: T[];
  diagnostics: ResourceDiagnostic[];
};
