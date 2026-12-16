export function journeySelections(patterns: readonly string[]): string[][];
export const browserJourneyGroups: string[][];
export const storefrontProofGroupIndex: number;
export const accountCareGroupIndex: number;
export const catalogueProductsGroupIndex: number;
export const remainderGroupIndex: number;
export function browserGroupNeedsCatalogueTemplate(index: number): boolean;
export function browserGroupConfigurations(index: number, proofConfiguration: string | undefined, allConfigurations: readonly string[]): string[];
export function storefrontProofFiles(managedRoot?: string): {
  expectations: RegExp; runner: RegExp; owned: RegExp; testIgnore: (string | RegExp)[];
};
export function storefrontProofPlaywrightArguments(scenarioId?: string, managedRoot?: string, width?: string): string[];
