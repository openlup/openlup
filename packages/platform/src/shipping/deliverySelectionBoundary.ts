import type { DeliverySelectionPort } from './deliverySelectionPort.js';
import type { PickupPointSearchPort } from './pickupPointSearchPort.js';
import type { DeliveryOption, PickupPoint } from './contracts/index.js';

/** Adapters decode their own dictionary and supply normalized options and point I/O. */
export function createDeliverySelectionBoundary(input: {
  dictionary: { valid: boolean; options: readonly DeliveryOption[] };
  acceptedCatalog: readonly DeliveryOption[];
  allowedCarriers: ReadonlySet<string>;
  fallbackValidation: DeliverySelectionPort['validatePickupPoint'];
  pointSources?: Readonly<Record<string, { getById(id: string): Promise<PickupPoint | null>; search: PickupPointSearchPort['searchPickupPoints'] }>>;
}): { source: 'dictionary' | 'static_accepted_catalog'; enabledCarriers: string[]; port: DeliverySelectionPort; searchPort: PickupPointSearchPort } {
  const dictionary = input.dictionary.valid;
  const source = dictionary ? 'dictionary' : 'static_accepted_catalog';
  const options = (dictionary ? input.dictionary.options : input.acceptedCatalog)
    .filter(option => (!dictionary && input.allowedCarriers.size === 0) || input.allowedCarriers.has(option.carrierKind));
  const enabledCarriers = dictionary ? [...input.allowedCarriers] : [...new Set(options.map(option => option.carrierKind))];
  const enabled = new Set(enabledCarriers);
  return { source, enabledCarriers,
    port: {
      async listOptions() { return options.map(option => ({ ...option })); },
      async validatePickupPoint(request) {
        if (!enabled.has(request.carrierKind)) return null;
        const points = input.pointSources?.[request.carrierKind];
        if (!points) return input.fallbackValidation(request);
        const id = request.pointId.trim();
        return id ? points.getById(id) : null;
      },
    },
    searchPort: { async searchPickupPoints(request) {
      if (!enabled.has(request.carrierKind)) return [];
      return input.pointSources?.[request.carrierKind]?.search(request) ?? [];
    } },
  };
}

const serviceFields = ['kind', 'deliveryKind', 'providerKind', 'carrierKind', 'carrierCode',
  'service', 'serviceCode', 'pickupPointRequired', 'addressRequired'] as const;

/** Recheck a server-held quote against current options and the carrier's canonical point. */
export async function recheckDeliverySelection(
  port: DeliverySelectionPort,
  quoted: { option: DeliveryOption; pickupPoint: PickupPoint | null },
): Promise<
  | { ok: true; option: DeliveryOption; pickupPoint: PickupPoint | null }
  | { ok: false; reason: 'service_unavailable' | 'point_unexpected' | 'point_required' | 'point_unavailable' }
> {
  const { option: expected, pickupPoint: point } = quoted;
  const matches = (await port.listOptions()).filter(option => option.id === expected.id);
  const [option] = matches;
  if (!option || matches.length !== 1 || !option.id?.trim() || !option.providerKind?.trim()
    || !option.carrierKind?.trim() || !option.service?.trim() || !option.carrierCode?.trim() || !option.serviceCode?.trim()
    || !['courier', 'parcel-locker'].includes(option.kind) || option.kind !== option.deliveryKind
    || option.pickupPointRequired !== (option.deliveryKind === 'parcel-locker')
    || serviceFields.some(field => option[field] !== expected[field])) {
    return { ok: false, reason: 'service_unavailable' };
  }
  if (!option.pickupPointRequired) {
    return point ? { ok: false, reason: 'point_unexpected' } : { ok: true, option, pickupPoint: null };
  }
  if (!point?.id.trim()) return { ok: false, reason: 'point_required' };
  if (point.provider !== option.carrierKind) return { ok: false, reason: 'point_unavailable' };
  const current = await port.validatePickupPoint({ pointId: point.id, carrierKind: option.carrierKind });
  if (!current || current.id !== point.id || current.provider !== option.carrierKind || current.name !== point.name
    || current.address.line1 !== point.address.line1 || current.address.postalCode !== point.address.postalCode
    || current.address.city !== point.address.city || current.address.country !== point.address.country) {
    return { ok: false, reason: 'point_unavailable' };
  }
  return { ok: true, option, pickupPoint: current };
}
