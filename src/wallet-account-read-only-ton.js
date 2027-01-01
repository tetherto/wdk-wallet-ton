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

import { WalletAccountReadOnly, NoSuchElementError } from '@tetherto/wdk-wallet'

import FailoverProvider from '@tetherto/wdk-failover-provider'

import { Address, beginCell, Cell, CellType, fromNano, internal, SendMode, toNano, TonClient, WalletContractV5R1 } from '@ton/ton'

import { signVerify } from '@ton/crypto'

import { getMessageSigningHash } from './message-signing.js'

/** @typedef {import('@ton/ton').MessageRelaxed} MessageRelaxed */
/** @typedef {import('@ton/ton').Transaction} TonTransactionReceipt */
/**
 * @template T
 * @typedef {import('@ton/ton').OpenedContract<T>} OpenedContract
 */

/** @typedef {import('@tetherto/wdk-wallet').TransactionResult} TransactionResult */
/** @typedef {import('@tetherto/wdk-wallet').TransferOptions} TransferOptions */
/** @typedef {import('@tetherto/wdk-wallet').TransferResult} TransferResult */
/** @typedef {import('@tetherto/wdk-wallet').TransactionReceipt} TransactionReceipt */
/** @typedef {import('@tetherto/wdk-wallet').WaitForTransactionOptions} WaitForTransactionOptions */

/**
 * The TON-specific fields added to a normalized transaction receipt.
 *
 * @typedef {Object} TonTransactionDetails
 * @property {TonTransactionReceipt | null} transaction - The native ton transaction, or null while the transaction is pending or dropped.
 */

/**
 * @typedef {Object} TonTransaction
 * @property {string} to - The transaction's recipient.
 * @property {number | bigint} value - The amount of tons to send to the recipient (in nanotons).
 * @property {boolean} [bounceable] - If set, overrides the bounceability of the transaction.
 * @property {string | Cell} [body] - Optional message body for smart contract interactions: a cell, a base64-encoded
 *   serialized cell (BoC), or any other string to send as a text comment.
 */

/**
 * @typedef {Object} TonClientConfig
 * @property {string} url - The url of the ton center api.
 * @property {string} [secretKey] - If set, uses an api-key to authenticate on the ton center api.
 */

/**
 * @typedef {Object} TonWalletConfig
 * @property {TonClientConfig | TonClient | Array<TonClientConfig | TonClient>} [tonClient] - The ton configuration or ton client {@link TonClient}. It's also possible to provide an array of configs or clients instead. In such case, connection errors will cause the wallet to automatically fallback on the next client in the list.
 * @property {number} [retries] - If set and if 'tonClient' is a list of ton configs or ton clients, the number of additional retry attempts after the initial call fails. Total attempts = `1 + retries`. For example, `retries: 3` with 4 clients will try each client once before throwing. If `retries` exceeds the number of clients, the failover will loop back and retry already-failed clients in round-robin order. Default: 3.
 * @property {number | bigint} [transferMaxFee] - The maximum fee amount for transfer operations.
 * @property {number | bigint} [transactionMaxFee] - The maximum fee amount for sendTransaction and signTransaction operations.
 */

const DUMMY_MESSAGE_VALUE = toNano(0.05)

const TON_CENTER_V3_URL = 'https://toncenter.com/api/v3'

const SECRET_KEY_NULL = Buffer.alloc(64)

const BOC_MAGICS = [0xb5ee9c72, 0x68ff65f3, 0xacc3a728]

/**
 * Returns the hash of the ordinary cell a code cell stands for: a library cell (an exotic cell
 * holding only the hash of the code) and the code it references run the same code, but their own
 * hashes differ.
 *
 * @param {Cell} code - The code cell.
 * @returns {Buffer} The code hash.
 */
function getCodeHash (code) {
  if (code.type === CellType.Library) {
    const slice = code.beginParse(true)

    slice.loadUint(8)

    return slice.loadBuffer(32)
  }

  return code.hash()
}
export default class WalletAccountReadOnlyTon extends WalletAccountReadOnly {
  /**
   * Creates a new ton read-only wallet account.
   *
   * @param {string | Uint8Array} publicKey - The account's public key.
   * @param {Omit<TonWalletConfig, 'transferMaxFee' | 'transactionMaxFee'>} [config] - The configuration object.
   */
  constructor (publicKey, config = { }) {
    if (typeof publicKey === 'string') {
      publicKey = Buffer.from(publicKey, 'hex')
    }

    const wallet = WalletContractV5R1.create({ workchain: 0, publicKey })

    const address = wallet.address.toString({ bounceable: false })

    super(address)

    /**
     * The read-only wallet account configuration.
     *
     * @protected
     * @type {Omit<TonWalletConfig, 'transferMaxFee' | 'transactionMaxFee'>}
     */
    this._config = config

    /**
     * The v5r1 wallet.
     *
     * @protected
     * @type {WalletContractV5R1}
     */
    this._wallet = wallet

    /**
     * The ton client.
     *
     * @protected
     * @type {TonClient | undefined}
     */
    this._tonClient = WalletAccountReadOnlyTon._buildTonClient(config)

    /**
     * The v5r1 wallet's contract.
     *
     * @protected
     * @type {OpenedContract<WalletContractV5R1> | undefined}
     */
    this._contract = this._tonClient?.open(this._wallet)
  }

  /**
   * Builds the ton client from the wallet configuration: a ton center config, an already-built
   * {@link TonClient} reused as-is, or a list of either (with internal api calls failing over).
   *
   * @protected
   * @param {Omit<TonWalletConfig, 'transferMaxFee' | 'transactionMaxFee'>} [config] - The configuration object.
   * @returns {TonClient | undefined} The ton client, or undefined if none is configured.
   */
  static _buildTonClient (config = {}) {
    const { tonClient, retries = 3 } = config

    if (Array.isArray(tonClient)) {
      return tonClient.length > 0
        ? WalletAccountReadOnlyTon._createTonClientWithFailoverApi(tonClient, retries)
        : undefined
    }

    if (tonClient) {
      return tonClient instanceof TonClient
        ? tonClient
        : new TonClient({ endpoint: tonClient.url, apiKey: tonClient.secretKey })
    }

    return undefined
  }

  /**
   * Verifies a message's signature.
   *
   * @param {string} message - The original message.
   * @param {string} signature - The signature to verify.
   * @returns {Promise<boolean>} True if the signature is valid.
   */
  async verify (message, signature) {
    const _signature = Buffer.from(signature, 'hex')
    return signVerify(getMessageSigningHash(message), _signature, this._wallet.publicKey)
  }

  /**
   * Returns the account's ton balance.
   *
   * @returns {Promise<bigint>} The ton balance (in nanotons).
   */
  async getBalance () {
    if (!this._tonClient) {
      throw new Error('The wallet must be connected to ton center to get balances.')
    }

    const balance = await this._contract.getBalance()

    return balance
  }

  /**
   * Returns the balance of the account for a specific token.
   *
   * @param {string} tokenAddress - The smart contract address of the token.
   * @returns {Promise<bigint>} The token balance (in base unit).
   */
  async getTokenBalance (tokenAddress) {
    if (!this._tonClient) {
      throw new Error('The wallet must be connected to ton center to get token balances.')
    }

    const { balance } = await this._getJettonWallet(tokenAddress, { allowUndeployed: true })

    return balance
  }

  /**
   * Quotes the costs of a send transaction operation.
   *
   * @param {TonTransaction} tx - The transaction.
   * @returns {Promise<Omit<TransactionResult, 'hash'>>} The transaction's quotes.
   */
  async quoteSendTransaction (tx) {
    if (!this._tonClient) {
      throw new Error('The wallet must be connected to ton center to quote send transaction operations.')
    }

    const message = await this._getTransactionMessage(tx)
    const transfer = await this._getUnsignedTransfer(message)
    const fee = await this._getTransferFee(transfer)

    return { fee }
  }

  /**
   * Quotes the costs of a transfer operation.
   *
   * @param {TransferOptions} options - The transfer's options.
   * @returns {Promise<Omit<TransferResult, 'hash'>>} The transfer's quotes.
   */

  async quoteTransfer (options) {
    if (!this._tonClient) {
      throw new Error('The wallet must be connected to ton center to quote transfer operations.')
    }

    const message = await this._getTokenTransferMessage(options, { allowUndeployed: true })
    const transfer = await this._getUnsignedTransfer(message)
    const fee = await this._getTransferFee(transfer)

    return { fee }
  }

  /**
   * Returns a transaction's receipt.
   *
   * @deprecated Use {@link getTransaction} instead, which returns a normalized, finality-based receipt. The raw ton transaction remains available on its `transaction` property.
   * @param {string} hash - The transaction's hash.
   * @returns {Promise<TonTransactionReceipt | null>} - The receipt, or null if the transaction has not been included in a block yet.
   */
  async getTransactionReceipt (hash) {
    const { transactions } = await this._fetchTransactionsByMessage(hash)

    if (!transactions || transactions.length === 0) {
      return null
    }

    const receipt = transactions[0]

    const rawAddress = receipt.account

    const [transaction] = await this._tonClient.getTransactions(rawAddress, {
      limit: 1,
      lt: receipt.lt,
      hash: receipt.hash,
      archival: true,
      inclusive: true
    })

    return transaction
  }

  /**
   * Returns a normalized, finality-based receipt for a transaction.
   *
   * The `hash` is the transaction's message body hash: the same value returned by the
   * writable account's `sendTransaction` / `transfer` (`transfer.hash()`, the hash of the
   * signed external-message body), which is exactly what TonCenter indexes as `body_hash`.
   *
   * Note: TonCenter only indexes transactions once they are included in a block, so a
   * returned receipt is always `confirmed` or `final` — there is no visible `pending`
   * (mempool) state through this API.
   *
   * @param {string} hash - The transaction's message body hash.
   * @returns {Promise<TransactionReceipt & TonTransactionDetails>} The normalized receipt (`success` only reflects the wallet's own transaction, not whether a recipient accepted or bounced a downstream message).
   * @throws {NoSuchElementError} If no transaction has been found for the given hash.
   */
  async getTransaction (hash) {
    const { transactions } = await this._fetchTransactionsByMessage(hash)

    if (!transactions || transactions.length === 0) {
      throw new NoSuchElementError(`No transaction found for '${hash}'.`)
    }

    const receipt = transactions[0]
    const rawAddress = receipt.account

    const [transaction] = await this._tonClient.getTransactions(rawAddress, {
      limit: 1,
      lt: receipt.lt,
      hash: receipt.hash,
      archival: true,
      inclusive: true
    })

    return {
      hash,
      finality: receipt.mc_block_seqno != null ? 'final' : 'confirmed',
      success: this._isTransactionSuccessful(transaction),
      block: receipt.mc_block_seqno ?? undefined,
      fee: transaction?.totalFees?.coins,
      transaction: transaction ?? null
    }
  }

  /**
   * Blocks until a transaction reaches the requested finality target, or times out.
   *
   * Note: there is no `dropped` path. A transaction TonCenter has not indexed yet is
   * indistinguishable from one that will never land, so it stays not-found and a dropped
   * transaction surfaces as a {@link TimeoutError} rather than resolving to a `dropped` receipt.
   *
   * @param {string} hash - The transaction's message body hash.
   * @param {WaitForTransactionOptions} [options] - The wait options.
   * @returns {Promise<TransactionReceipt & TonTransactionDetails>} The terminal receipt for the finality target reached (`success` only reflects the wallet's own transaction, not whether a recipient accepted or bounced a downstream message).
   * @throws {TimeoutError} If the target is not reached before the timeout.
   */
  async waitForTransaction (hash, options = {}) {
    return await super.waitForTransaction(hash, options)
  }

  /**
   * Fetches the TON Center v3 transactions matching the given message body hash.
   *
   * @protected
   * @param {string} hash - The message body hash.
   * @returns {Promise<{ transactions?: Array<Object> }>} The TON Center response payload.
   * @throws {Error} If the TON Center request returns a non-OK HTTP status.
   */
  async _fetchTransactionsByMessage (hash) {
    const { baseUrl, apiKey } = this._resolveTonCenterEndpoint()

    const query = new URLSearchParams({
      body_hash: hash,
      limit: 1
    })

    const url = `${baseUrl}/transactionsByMessage?${query.toString()}`

    const response = apiKey
      ? await fetch(url, { headers: { 'X-Api-Key': apiKey } })
      : await fetch(url)

    if (!response.ok) {
      throw new Error(`TON Center request failed with status ${response.status}.`)
    }

    return await response.json()
  }

  /**
   * Resolves the TON Center v3 REST base URL and api key from the configured client.
   *
   * @protected
   * @returns {{ baseUrl: string, apiKey: string | undefined }} The resolved endpoint.
   */
  _resolveTonCenterEndpoint () {
    // TonClient only keeps the endpoint in its `parameters`; the api key lives in its api.
    // With a failover api, `api` points at the active client, so the key stays paired with its url.
    const api = this._tonClient?.api
    const endpoint = api?.endpoint ?? this._tonClient?.parameters?.endpoint
    const apiKey = api?.parameters?.apiKey ?? this._tonClient?.parameters?.apiKey

    let baseUrl = TON_CENTER_V3_URL

    if (endpoint) {
      try {
        baseUrl = `${new URL(endpoint).origin}/api/v3`
      } catch {
        baseUrl = TON_CENTER_V3_URL
      }
    }

    return { baseUrl, apiKey }
  }

  /**
   * Returns whether the wallet's own committed transaction executed successfully (not downstream recipient delivery), or undefined when the execution result can't be determined.
   *
   * @protected
   * @param {TonTransactionReceipt} [transaction] - The native ton transaction.
   * @returns {boolean | undefined} The execution result.
   */
  _isTransactionSuccessful (transaction) {
    const description = transaction?.description

    if (!description || description.type !== 'generic') {
      return undefined
    }

    if (description.aborted) {
      return false
    }

    if (description.computePhase?.type === 'vm' && !description.computePhase.success) {
      return false
    }

    if (description.actionPhase && !description.actionPhase.success) {
      return false
    }

    if (description.actionPhase?.skippedActions > 0) {
      return false
    }

    return true
  }

  /**
   * Creates a TON client whose internal API calls fail over across configured clients.
   *
   * @protected
   * @param {Array<TonClientConfig | TonClient>} tonClients - TON client configs or clients.
   * @param {number} retries - The number of failover retries.
   * @returns {TonClient} The TON client with a failover API.
   */
  static _createTonClientWithFailoverApi (tonClients, retries) {
    const failoverProvider = new FailoverProvider({ retries })

    const clients = tonClients.map((entry) => {
      return entry instanceof TonClient
        ? entry
        : new TonClient({ endpoint: entry.url, apiKey: entry.secretKey })
    })

    for (const { api } of clients) {
      // The api deletes 'inclusive' from the options it receives, so each attempt needs its own copy.
      failoverProvider.addProvider(Object.assign(Object.create(api), {
        getTransactions: (address, options) => api.getTransactions(address, { ...options })
      }))
    }

    const [primaryClient] = clients
    const tonClient = new TonClient({
      endpoint: primaryClient.parameters.endpoint
    })
    tonClient.api = failoverProvider.initialize()

    return tonClient
  }

  /**
   * Returns the verified jetton wallet address of the given jetton.
   *
   * @protected
   * @param {string} tokenAddress - The jetton token address.
   * @param {{ allowUndeployed?: boolean }} [options] - If `allowUndeployed` is set, an address with no contract deployed is accepted.
   * @returns {Promise<Address>} The jetton wallet address.
   */
  async _getJettonWalletAddress (tokenAddress, options) {
    const { address } = await this._getJettonWallet(tokenAddress, options)

    return address
  }

  /**
   * Returns the account's jetton wallet for the given jetton, after checking on chain that the
   * address reported by the jetton master is that wallet.
   *
   * @protected
   * @param {string} tokenAddress - The jetton token address.
   * @param {{ allowUndeployed?: boolean }} [options] - If `allowUndeployed` is set, an address with no contract deployed is accepted (with a zero balance).
   * @returns {Promise<{ address: Address, balance: bigint }>} The jetton wallet address and balance.
   * @throws {Error} If the address is not the account's wallet for this jetton.
   */
  async _getJettonWallet (tokenAddress, { allowUndeployed = false } = {}) {
    const invalidJettonWallet = 'The jetton master returned an invalid jetton wallet address.'

    tokenAddress = Address.parse(tokenAddress)

    const owner = this._wallet.address

    const { stack } = await this._tonClient.runMethod(tokenAddress, 'get_wallet_address', [{
      type: 'slice',
      cell: beginCell().storeAddress(owner).endCell()
    }])

    const address = stack.readAddress()

    const { code } = await this._tonClient.getContractState(address)

    if (!code) {
      if (allowUndeployed) {
        return { address, balance: 0n }
      }

      throw new Error('The account has no jetton wallet deployed for this token.')
    }

    const { stack: masterStack } = await this._tonClient.runMethod(tokenAddress, 'get_jetton_data', [])

    // total_supply, mintable, admin_address, jetton_content, jetton_wallet_code
    masterStack.skip(4)
    const expectedCode = masterStack.readCell()

    if (!getCodeHash(Cell.fromBoc(code)[0]).equals(getCodeHash(expectedCode))) {
      throw new Error(invalidJettonWallet)
    }

    const { stack: walletStack } = await this._tonClient.runMethod(address, 'get_wallet_data', [])

    // balance, owner_address, jetton_master_address, jetton_wallet_code
    const balance = walletStack.readBigNumber()

    if (!walletStack.readAddress().equals(owner) || !walletStack.readAddress().equals(tokenAddress)) {
      throw new Error(invalidJettonWallet)
    }

    return { address, balance }
  }

  /**
   * Creates and returns an internal message to execute the given transaction.
   *
   * @protected
   * @param {TonTransaction} tx - The transaction.
   * @returns {Promise<MessageRelaxed>} The internal message.
   */
  async _getTransactionMessage ({ to, value, bounceable, body }) {
    const { isBounceable } = Address.parseFriendly(to)

    if (typeof body === 'string') {
      body = this._parseStringBody(body)
    }

    const message = internal({
      to,
      value: fromNano(value),
      bounce: bounceable ?? isBounceable,
      body: body || ''
    })

    return message
  }

  /**
   * Parses a string message body: a string carrying the BoC magic prefix is decoded as a
   * base64-encoded serialized cell, any other string is kept as-is to be sent as a text comment.
   *
   * The magic prefix makes the intent unambiguous, so a recognized serialized cell that fails
   * to decode throws instead of being silently sent as a text comment.
   *
   * @protected
   * @param {string} body - The string message body.
   * @returns {Cell | string} The decoded cell, or the original string.
   * @throws If the body carries the BoC magic prefix but is not a valid serialized cell.
   */
  _parseStringBody (body) {
    const bytes = Buffer.from(body, 'base64')
    const isBoc = bytes.length >= 4 && BOC_MAGICS.includes(bytes.readUInt32BE(0))

    return isBoc ? Cell.fromBase64(body) : body
  }

  /**
   * Creates and returns an internal message to execute the given token transfer.
   *
   * @protected
   * @param {TransferOptions} options - The transfer's options.
   * @param {{ allowUndeployed?: boolean }} [options] - If `allowUndeployed` is set, an address with no contract deployed is accepted.
   * @returns {Promise<MessageRelaxed>} The internal message.
   */
  async _getTokenTransferMessage ({ token, recipient, amount }, { allowUndeployed = false } = {}) {
    recipient = Address.parse(recipient)

    const address = this._wallet.address

    const queryId = this._generateQueryId()

    const jettonWalletAddress = await this._getJettonWalletAddress(token, { allowUndeployed })

    const body = beginCell()
      .storeUint(0x0f8a7ea5, 32)
      .storeUint(queryId, 64)
      .storeCoins(amount)
      .storeAddress(recipient)
      .storeAddress(address)
      .storeBit(false)
      .storeCoins(1n)
      .storeMaybeRef(null)
      .endCell()

    const message = internal({
      to: jettonWalletAddress,
      value: DUMMY_MESSAGE_VALUE,
      bounce: true,
      body
    })

    return message
  }

  /**
   * Creates and returns a v5r1 transfer to execute the given message, signed with a placeholder key.
   * Fee estimates use it, so the ton center never receives a transfer it could broadcast.
   *
   * @protected
   * @param {MessageRelaxed} message - The message.
   * @returns {Promise<Cell>} The unsigned v5r1 transfer.
   */
  async _getUnsignedTransfer (message) {
    const seqno = await this._contract.getSeqno()

    const transfer = this._contract.createTransfer({
      secretKey: SECRET_KEY_NULL,
      sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
      messages: [message],
      seqno
    })

    return transfer
  }

  /**
   * Returns the fee of a transfer.
   *
   * @protected
   * @param {Cell} transfer - The transfer.
   * @returns {Promise<bigint>} The transfer's fee.
   */
  async _getTransferFee (transfer) {
    /* eslint-disable camelcase */

    const address = this._wallet.address

    const { code, data } = await this._tonClient.getContractState(address)

    const { source_fees } = await this._tonClient.estimateExternalMessageFee(address, {
      body: transfer,
      initCode: !code ? this._wallet.init.code : null,
      initData: !data ? this._wallet.init.data : null
    })

    const { in_fwd_fee, storage_fee, gas_fee, fwd_fee } = source_fees

    const fee = in_fwd_fee + storage_fee + gas_fee + fwd_fee

    return BigInt(fee)
  }

  /**
   * Generates and returns a random 64-bit unsigned integer for use as a queryId.
   *
   * @protected
   * @returns {bigint} The random queryId.
   */
  _generateQueryId () {
    const bytes = new Uint8Array(8)
    globalThis.crypto.getRandomValues(bytes)

    let queryId = 0n
    for (const byte of bytes) {
      queryId = (queryId << 8n) | BigInt(byte)
    }

    return queryId
  }
}
