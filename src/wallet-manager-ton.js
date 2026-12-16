// Copyright 2024 Tether Operations Limited
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
'use strict'

import WalletManager from '@tetherto/wdk-wallet'

import WalletAccountTon, { normalizeDerivationPath } from './wallet-account-ton.js'

/** @typedef {import('@ton/ton').TonClient} TonClient */

/** @typedef {import('@tetherto/wdk-wallet').FeeRates} FeeRates */

/** @typedef {import('./wallet-account-ton.js').TonWalletConfig} TonWalletConfig */

const TON_API_URL = 'https://tonapi.io/v2'

export default class WalletManagerTon extends WalletManager {
  /**
   * Creates a new wallet manager for the ton blockchain.
   *
   * @param {string | Uint8Array} seed - A [BIP-39](https://github.com/bitcoin/bips/blob/master/bip-0039.mediawiki) mnemonic seed phrase, or a raw BIP-32 master seed (16-64 bytes).
   * @param {TonWalletConfig} [config] - The configuration object.
   */
  constructor (seed, config = {}) {
    super(seed, config)

    /**
     * The ton wallet configuration.
     *
     * @protected
     * @type {TonWalletConfig}
     */
    this._config = config

    /**
     * The ton client. Shared with every account this manager creates, so two accounts never
     * open two clients for the same endpoint.
     *
     * @protected
     * @type {TonClient | undefined}
     */
    this._tonClient = WalletAccountTon._buildTonClient(config)
  }

  /**
   * Returns the wallet account at a specific index (see [BIP-44](https://github.com/bitcoin/bips/blob/master/bip-0044.mediawiki)).
   *
   * @example
   * // Returns the account with derivation path m/44'/607'/index'
   * const account = await wallet.getAccount(1);
   * @param {number} [index] - The index of the account to get (default: 0).
   * @returns {Promise<WalletAccountTon>} The account.
   */
  async getAccount (index = 0) {
    return await this.getAccountByPath(`${index}'`)
  }

  /**
   * Returns the wallet account at a specific BIP-44 derivation path.
   *
   * @example
   * // Returns the account with derivation path m/44'/607'/0'/0'/1'
   * const account = await wallet.getAccountByPath("0'/0/1");
   * @param {string} path - The derivation path (e.g. "0'/0/0"). Unhardened segments and
   * leading zeros are accepted and normalized to the fully hardened path the account derives.
   * @returns {Promise<WalletAccountTon>} The account.
   */
  async getAccountByPath (path) {
    // Normalize before the cache lookup so distinct path strings that name the
    // same key (e.g. "0" and "0'", or "00'" and "0'") share one account.
    const normalizedPath = normalizeDerivationPath(path)

    if (!this._accounts[normalizedPath]) {
      const account = new WalletAccountTon(this.seed, normalizedPath, this._accountConfig())

      this._accounts[normalizedPath] = account
    }

    return this._accounts[normalizedPath]
  }

  /**
   * Builds the account config, injecting the manager's shared ton client so accounts reuse
   * it instead of opening their own.
   *
   * @private
   * @returns {TonWalletConfig} The account configuration.
   */
  _accountConfig () {
    return { ...this._config, tonClient: this._tonClient }
  }

  /**
   * Returns the current fee rates.
   *
   * @returns {Promise<FeeRates>} The fee rates (in nanotons).
   */
  async getFeeRates () {
    /* eslint-disable camelcase */

    const response = await fetch(`${TON_API_URL}/blockchain/config/raw`)

    const { config: { config_param21 } } = await response.json()
    const gasPrice = config_param21.gas_limits_prices.gas_flat_pfx.other.gas_prices_ext.gas_price
    const feeRate = Math.round(gasPrice / 65_536)

    return {
      normal: BigInt(feeRate),
      fast: BigInt(feeRate)
    }
  }
}
