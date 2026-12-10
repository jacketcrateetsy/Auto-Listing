import type { MarketplaceType } from '../../src/types/domain.ts';
import { CustomMarketplaceAdapter } from './CustomMarketplaceAdapter.ts';
import { DarazAdapter } from './DarazAdapter.ts';
import { ShopifyAdapter } from './ShopifyAdapter.ts';
import { WooCommerceAdapter } from './WooCommerceAdapter.ts';
import type { AdapterCapabilities, MarketplaceAdapter } from './types.ts';

const ADAPTERS: Record<MarketplaceType, MarketplaceAdapter> = {
  daraz: new DarazAdapter(),
  shopify: new ShopifyAdapter(),
  woocommerce: new WooCommerceAdapter(),
  custom: new CustomMarketplaceAdapter(),
};

export function getMarketplaceAdapter(type: MarketplaceType): MarketplaceAdapter {
  const adapter = ADAPTERS[type];
  if (!adapter) {
    throw new Error(`Unsupported marketplace adapter type: ${String(type)}`);
  }
  return adapter;
}

export function listAdapterCapabilities(): AdapterCapabilities[] {
  return Object.values(ADAPTERS).map((adapter) => adapter.capabilities);
}
