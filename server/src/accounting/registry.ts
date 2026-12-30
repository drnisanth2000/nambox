// W2-D2: Provider-agnostic Accounting Connector registry.
import { ApiError } from '../../../web/src/api/errors.js';
import { createOdooConnector } from './odooConnector.js';
import { createTallyPrimeConnector } from './tallyPrimeConnector.js';
import {
  ACCOUNTING_PROVIDERS,
  isAccountingProvider,
  type AccountingConnector,
  type AccountingConnectorMetadata,
  type AccountingProvider,
} from './types.js';
import { createZohoBooksConnector, type ZohoBooksConnectorOptions } from './zohoBooksConnector.js';

export interface AccountingRegistryOptions {
  zohoBooks?: ZohoBooksConnectorOptions;
  overrides?: Partial<Record<AccountingProvider, AccountingConnector>>;
}

export class AccountingConnectorRegistry {
  private readonly connectors: Map<AccountingProvider, AccountingConnector>;

  constructor(options: AccountingRegistryOptions = {}) {
    this.connectors = new Map<AccountingProvider, AccountingConnector>([
      ['zoho_books', options.overrides?.zoho_books ?? createZohoBooksConnector(options.zohoBooks)],
      ['odoo', options.overrides?.odoo ?? createOdooConnector()],
      ['tally_prime', options.overrides?.tally_prime ?? createTallyPrimeConnector()],
    ]);
  }

  get(provider: string): AccountingConnector {
    if (!isAccountingProvider(provider)) {
      throw new ApiError(
        422,
        'invalid_params',
        `Unknown accounting provider "${provider}". Expected one of: ${ACCOUNTING_PROVIDERS.join(', ')}`,
      );
    }
    return this.connectors.get(provider)!;
  }

  list(): AccountingConnectorMetadata[] {
    return ACCOUNTING_PROVIDERS.map((provider) => {
      const c = this.connectors.get(provider)!;
      return {
        provider: c.provider,
        display_name: c.displayName,
        status: c.status,
        supports_approval_flow: c.supportsApprovalFlow,
      };
    });
  }
}

const defaultRegistry = new AccountingConnectorRegistry();

export function getAccountingConnector(
  provider: string,
  options?: AccountingRegistryOptions,
): AccountingConnector {
  if (!options) return defaultRegistry.get(provider);
  return new AccountingConnectorRegistry(options).get(provider);
}

export function listAccountingConnectors(
  options?: AccountingRegistryOptions,
): AccountingConnectorMetadata[] {
  if (!options) return defaultRegistry.list();
  return new AccountingConnectorRegistry(options).list();
}
