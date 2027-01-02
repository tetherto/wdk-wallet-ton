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

import { sign } from '@ton/crypto'

import { Cell, SendMode } from '@ton/ton'

import nacl from 'tweetnacl'
import HDKey from 'micro-key-producer/slip10.js'

// eslint-disable-next-line camelcase
import { sodium_memzero } from 'sodium-universal'

import * as bip39 from 'bip39'

import WalletAccountReadOnlyTon from './wallet-account-read-only-ton.js'
import { getMessageSigningHash } from './message-signing.js'

/** @typedef {import('@ton/ton').MessageRelaxed} MessageRelaxed */
/** @typedef {import('@ton/ton').Transaction} TonTransactionReceipt */

/** @typedef {import('@tetherto/wdk-wallet').IWalletAccount} IWalletAccount */

/** @typedef {import('@tetherto/wdk-wallet').KeyPair} KeyPair */
/** @typedef {import('@tetherto/wdk-wallet').TransactionResult} TransactionResult */
/** @typedef {import('@tetherto/wdk-wallet').TransferOptions} TransferOptions */
/** @typedef {import('@tetherto/wdk-wallet').TransferResult} TransferResult */

/** @typedef {import('./wallet-account-read-only-ton.js').TonTransaction} TonTransaction */
/** @typedef {import('./wallet-account-read-only-ton.js').TonClientConfig} TonClientConfig */
/** @typedef {import('./wallet-account-read-only-ton.js').TonWalletConfig} TonWalletConfig */

const BIP_44_TON_DERIVATION_PATH_PREFIX = "m/44'/607'"

/**
 * Normalizes a relative BIP-44 derivation path so that every segment names the
 * key it actually derives: leading zeros are stripped, and unhardened segments
 * are hardened, matching the forced-hardened derivation applied by `derivePath`.
 *
 * SLIP-0010 ed25519 has no unhardened derivation, so `derivePath` hardens every
 * segment. Without this normalization the account would report the unhardened
 * path while holding the hardened key, and two distinct path strings would
 * alias the same key.
 *
 * @param {string} path - The relative derivation path (e.g. "0'/0/0").
 * @returns {string} The normalized path, with every segment hardened and no leading zeros.
 */
export function normalizeDerivationPath (path) {
  if (typeof path !== 'string') return path

  return path.split('/').map(segment => {
    const match = /^(\d+)('?)$/.exec(segment)

    // Leave malformed segments untouched so the deriver reports them.
    if (!match) return segment

    const index = Number(match[1])

    // Leave out-of-range indexes untouched so the deriver reports them.
    if (!Number.isSafeInteger(index)) return segment

    return `${index}'`
  }).join('/')
}

function derivePath (seed, path) {
  const hdKey = HDKey.fromMasterSeed(seed)
  const { privateKey } = hdKey.derive(path, true)
  const keyPair = nacl.sign.keyPair.fromSeed(privateKey)

  sodium_memzero(privateKey)

  return keyPair
}

/** @implements {IWalletAccount<Cell>} */
export default class WalletAccountTon extends WalletAccountReadOnlyTon {
  /**
   * Creates a new ton wallet account.
   *
   * @param {string | Uint8Array} seed - A [BIP-39](https://github.com/bitcoin/bips/blob/master/bip-0039.mediawiki) mnemonic seed phrase, or a raw BIP-32 master seed (16-64 bytes).
   * @param {string} path - The BIP-44 derivation path (e.g. "0'/0/0").
   * @param {TonWalletConfig} [config] - The configuration object.
   */
  constructor (seed, path, config = { }) {
    if (typeof seed === 'string') {
      if (!bip39.validateMnemonic(seed)) {
        throw new Error('The seed phrase is invalid.')
      }

      seed = bip39.mnemonicToSeedSync(seed)
    }

    path = BIP_44_TON_DERIVATION_PATH_PREFIX + '/' + normalizeDerivationPath(path)

    const keyPair = derivePath(seed, path)

    super(keyPair.publicKey, config)

    /**
     * The wallet account configuration.
     *
     * @protected
     * @type {TonWalletConfig}
     */
    this._config = config

    /** @private */
    this._path = path

    /** @private */
    this._keyPair = keyPair
  }

  /**
   * The derivation path of this account (see [BIP-44](https://github.com/bitcoin/bips/blob/master/bip-0044.mediawiki)).
   *
   * @type {string}
   */
  get path () {
    return this._path
  }

  /**
   * The account's key pair.
   *
   * The uint8 arrays are bound to the wallet account, so any external change will reflect to the internal representation. For this reason,
   * it's strongly recommended to treat the key pair as a read-only view of the keys. While it's still technically possible to alter their
   * content, client code should never do so.
   *
   * @type {KeyPair}
   */
  get keyPair () {
    return {
      publicKey: this._keyPair.publicKey,
      privateKey: this._keyPair.secretKey ?? null
    }
  }

  /**
   * Signs a message.
   *
   * @param {string} message - The message to sign.
   * @returns {Promise<string>} The message's signature.
   */
  async sign (message) {
    return sign(getMessageSigningHash(message), this._keyPair.secretKey)
      .toString('hex')
  }

  /**
   * Signs a transaction.
   *
   * @param {TonTransaction} tx - The transaction to sign.
   * @returns {Promise<Cell>} The signed external-message body as a TON Cell.
   * @throws {Error} If the transaction's cost exceeds the maximum transaction fee option.
   */
  async signTransaction (tx) {
    if (!this._tonClient) {
      throw new Error('The wallet must be connected to ton center to sign transactions.')
    }

    const message = await this._getTransactionMessage(tx)

    // eslint-disable-next-line eqeqeq
    if (this._config.transactionMaxFee != undefined) {
      const fee = await this._getTransferFee(await this._getUnsignedTransfer(message))
      if (fee > this._config.transactionMaxFee) {
        throw new Error('Exceeded maximum fee cost for transaction operation.')
      }
    }

    return await this._getTransfer(message)
  }

  /**
   * Quotes the costs of a send transaction operation.
   *
   * @param {TonTransaction | Cell} tx - The transaction, or a signed transfer as a TON Cell.
   * @returns {Promise<Omit<TransactionResult, 'hash'>>} The transaction's quotes.
   */
  async quoteSendTransaction (tx) {
    if (tx instanceof Cell) {
      if (!this._tonClient) {
        throw new Error('The wallet must be connected to ton center to quote send transaction operations.')
      }

      const fee = await this._getTransferFee(tx)

      return { fee }
    }

    return await super.quoteSendTransaction(tx)
  }

  /**
   * Sends a transaction.
   *
   * @param {TonTransaction | Cell} tx - The transaction, or a signed transfer as a TON Cell.
   * @returns {Promise<TransactionResult>} The transaction's result.
   * @throws {Error} If the transaction's cost exceeds the maximum transaction fee option.
   */
  async sendTransaction (tx) {
    if (!this._tonClient) {
      throw new Error('The wallet must be connected to ton center to send transactions.')
    }

    const message = tx instanceof Cell ? undefined : await this._getTransactionMessage(tx)

    const fee = await this._getTransferFee(message ? await this._getUnsignedTransfer(message) : tx)

    // eslint-disable-next-line eqeqeq
    if (this._config.transactionMaxFee != undefined && fee > this._config.transactionMaxFee) {
      throw new Error('Exceeded maximum fee cost for transaction operation.')
    }

    const transfer = message ? await this._getTransfer(message) : tx

    await this._contract.send(transfer)

    return {
      hash: transfer.hash().toString('hex'),
      fee
    }
  }

  /**
   * Transfers a token to another address.
   *
   * @param {TransferOptions} options - The transfer's options.
   * @returns {Promise<TransferResult>} The transfer's result.
   * @throws {Error} If the transfer's cost exceeds the maximum transfer fee option.
   */

  async transfer (options) {
    if (!this._tonClient) {
      throw new Error('The wallet must be connected to ton center to transfer tokens.')
    }

    const message = await this._getTokenTransferMessage(options)
    const fee = await this._getTransferFee(await this._getUnsignedTransfer(message))

    // eslint-disable-next-line eqeqeq
    if (this._config.transferMaxFee != undefined && fee > this._config.transferMaxFee) {
      throw new Error('Exceeded maximum fee cost for transfer operations.')
    }

    const transfer = await this._getTransfer(message)

    await this._contract.send(transfer)

    return {
      hash: transfer.hash().toString('hex'),
      fee
    }
  }

  /**
   * Returns a read-only copy of the account.
   *
   * @returns {Promise<WalletAccountReadOnlyTon>} The read-only account.
   */
  async toReadOnlyAccount () {
    if (!this._tonReadOnlyAccount) {
      this._tonReadOnlyAccount = new WalletAccountReadOnlyTon(this._keyPair.publicKey, { ...this._config, tonClient: this._tonClient })
    }

    return this._tonReadOnlyAccount
  }

  /**
   * Disposes the wallet account, erasing the private key from the memory.
   */
  dispose () {
    sodium_memzero(this._keyPair.secretKey)

    this._keyPair.secretKey = undefined
  }

  /**
   * Creates and returns a v5r1 transfer to execute the given message, signed with the account's key.
   *
   * @protected
   * @param {MessageRelaxed} message - The message.
   * @returns {Promise<Cell>} The signed v5r1 transfer.
   */
  async _getTransfer (message) {
    const seqno = await this._contract.getSeqno()

    const transfer = this._contract.createTransfer({
      secretKey: this._keyPair.secretKey,
      sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
      messages: [message],
      seqno
    })

    return transfer
  }
}
