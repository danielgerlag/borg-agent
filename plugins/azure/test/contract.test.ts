import { describe, expect, it } from "vitest";
import { parseAzureConfig } from "../src/config";
import {
  azureAuthModeSchema,
  azureConnect,
  azureDisconnect,
  azureGetStatus,
} from "../src/contract";

describe("azure commands", () => {
  it("uses the contract auth modes and keeps api-key as the config default", () => {
    expect(parseAzureConfig({}).authMode).toBe("api-key");
    expect(azureAuthModeSchema.options).toEqual(["api-key", "azure-default"]);
    for (const authMode of azureAuthModeSchema.options) {
      expect(parseAzureConfig({ authMode }).authMode).toBe(authMode);
    }
    expect(() => parseAzureConfig({ authMode: "unknown" })).toThrow();
  });

  it("exports the status, connect, and disconnect commands", () => {
    expect(azureGetStatus.id).toBe("borg.azure.getStatus");
    expect(azureConnect.id).toBe("borg.azure.connect");
    expect(azureDisconnect.id).toBe("borg.azure.disconnect");
  });

  it("parses status without secret fields", () => {
    expect(
      azureGetStatus.output.parse({
        hasKey: false,
        connected: true,
        authMode: "azure-default",
      }),
    ).toEqual({
      hasKey: false,
      connected: true,
      authMode: "azure-default",
    });
  });
});
