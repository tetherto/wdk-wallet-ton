import { beforeEach, describe, expect, test, jest } from '@jest/globals'
import { beginCell, Address, SendMode, internal, fromNano, TonClient, TupleReader, WalletContractV5R1 } from '@ton/ton'
import { JettonMinter } from '@ton-community/assets-sdk'

import BlockchainWithLogs from './blockchain-with-logs.js'
import createTonCenterAdapter from './fake-ton-center.js'
import FakeTonClient, { ACTIVE_ACCOUNT_FEE, UNINITIALIZED_ACCOUNT_FEE } from './fake-ton-client.js'

import { WalletAccountReadOnlyTon } from '../index.js'
import { NoSuchElementError } from '@tetherto/wdk-wallet'

const PUBLIC_KEY = 'f2ade24192b5a0fba669da730d105088a3a848519f43b27f24bdd8395eb26b8f'
const PRIVATE_KEY = '904a9fec5f3e5bea8f1b4c5180828843e6acd58c198967fd56b4159b44b5a68ef2ade24192b5a0fba669da730d105088a3a848519f43b27f24bdd8395eb26b8f'

const ACCOUNT = {
  address: 'UQAvTZZjLwb1qnnuP1szbILyQyZT2zpSRX_Bw-fh4O9QojNi',
  rawAddress: '0:2f4d96632f06f5aa79ee3f5b336c82f2432653db3a52457fc1c3e7e1e0ef50a2',
  keyPair: {
    publicKey: Buffer.from(PUBLIC_KEY, 'hex'),
    privateKey: Buffer.from(PRIVATE_KEY, 'hex')
  }
}

const TON_CENTER_URL = 'https://dummy-ton-center.url/api/v2/jsonRPC'

const TREASURY_BALANCE = 1_000_000_000_000n

const INITIAL_BALANCE = 1_000_000_000n
const INITIAL_TOKEN_BALANCE = 100_000n
const ACCOUNT_INITIALIZATION_GAS_COST = 218_400n

async function deployTestToken (blockchain, deployer) {
  const jettonMinter = JettonMinter.createFromConfig({
    admin: deployer.address,
    content: beginCell().storeStringTail('TestToken').endCell()
  })

  const testToken = blockchain.openContract(jettonMinter)

  await testToken.sendDeploy(deployer.getSender())

  return testToken
}

describe('WalletAccountReadOnlyTon', () => {
  let blockchain, treasury, testToken, account

  async function sendTonsTo (to, value, options = { }) {
    await treasury.send({ to: Address.parse(to), value, init: options.init })
  }

  async function sendTestTokensTo (to, value) {
    await testToken.sendMint(treasury.getSender(), Address.parse(to), value)
  }

  async function createAccountTransactions () {
    const { init } = WalletContractV5R1.create({ workchain: 0, publicKey: ACCOUNT.keyPair.publicKey })
    const transactions = []

    for (const value of [INITIAL_BALANCE, 2_000_000n, 3_000_000n]) {
      await sendTonsTo(ACCOUNT.address, value, { init })
      transactions.unshift(blockchain.lastTransaction)
    }

    return transactions
  }

  function mockTransactionByMessage (transaction, options = { }) {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        transactions: [{
          account: ACCOUNT.rawAddress,
          lt: transaction.lt.toString(),
          hash: transaction.hash().toString('base64'),
          ...options
        }]
      })
    })
  }

  describe('_generateQueryId', () => {
    test('should not use Math.random', () => {
      const mathRandom = jest.spyOn(Math, 'random').mockReturnValue(0.5)

      try {
        const queryId1 = account._generateQueryId()
        const queryId2 = account._generateQueryId()

        expect(queryId1).not.toBe(queryId2)
      } finally {
        mathRandom.mockRestore()
      }
    })

    test('should generate unique values in the full 64-bit range', () => {
      const queryIds = Array.from({ length: 100 }, () => account._generateQueryId())

      expect(new Set(queryIds).size).toBe(queryIds.length)
      expect(queryIds.every(queryId => queryId >= 0n && queryId <= 0xffffffffffffffffn)).toBe(true)
    })
  })

  beforeEach(async () => {
    blockchain = await BlockchainWithLogs.create()
    treasury = await blockchain.treasury('treasury', { balance: TREASURY_BALANCE })
    testToken = await deployTestToken(blockchain, treasury)

    const tonClient = new FakeTonClient(blockchain)
    account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey, { tonClient })
  })

  describe('getAddress', () => {
    test('should return the correct address', async () => {
      const address = await account.getAddress()

      expect(address).toBe(ACCOUNT.address)
    })
  })

  describe('getBalance', () => {
    test('should return the correct balance of the account', async () => {
      await sendTonsTo(ACCOUNT.address, INITIAL_BALANCE, { init: account._wallet.init })

      const balance = await account.getBalance()

      expect(balance).toEqual(INITIAL_BALANCE - ACCOUNT_INITIALIZATION_GAS_COST)
    })

    test('should throw if the account is not connected to the ton center', async () => {
      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey)

      await expect(account.getBalance())
        .rejects.toThrow('The wallet must be connected to ton center to get balances.')
    })
  })

  describe('getTokenBalance', () => {
    test('should return the correct token balance of the account', async () => {
      await sendTestTokensTo(ACCOUNT.address, INITIAL_TOKEN_BALANCE)

      const balance = await account.getTokenBalance(testToken.address.toString())

      expect(balance).toEqual(INITIAL_TOKEN_BALANCE)
    })

    test('should read the wallet data only once', async () => {
      await sendTestTokensTo(ACCOUNT.address, INITIAL_TOKEN_BALANCE)

      const runMethod = jest.spyOn(account._tonClient, 'runMethod')

      await account.getTokenBalance(testToken.address.toString())

      expect(runMethod.mock.calls.filter(([, name]) => name === 'get_wallet_data')).toHaveLength(1)
    })

    test('should return zero if the account has no jetton wallet', async () => {
      const balance = await account.getTokenBalance(testToken.address.toString())

      expect(balance).toBe(0n)
    })

    test('should throw if the account is not connected to the ton center', async () => {
      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey)

      await expect(account.getTokenBalance(testToken.address.toString()))
        .rejects.toThrow('The wallet must be connected to ton center to get token balances.')
    })
  })

  describe('quoteTransaction', () => {
    test('should successfully quote a transaction for an uninitialized account', async () => {
      const TRANSACTION = {
        to: 'UQAMM7wsXH_0T7aLFJvyD1RS_KBSt6AqGV8c4i_2PUMscnoY',
        value: 1_000
      }

      const { fee } = await account.quoteSendTransaction(TRANSACTION)

      expect(fee).toEqual(UNINITIALIZED_ACCOUNT_FEE)
    })

    test('should successfully quote a transaction for an active account', async () => {
      const TRANSACTION = {
        to: 'UQAMM7wsXH_0T7aLFJvyD1RS_KBSt6AqGV8c4i_2PUMscnoY',
        value: 1_000
      }

      await sendTonsTo(ACCOUNT.address, INITIAL_BALANCE, { init: account._wallet.init })

      const { fee } = await account.quoteSendTransaction(TRANSACTION)

      expect(fee).toEqual(ACTIVE_ACCOUNT_FEE)
    })

    test('should throw if the account is not connected to ton center', async () => {
      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey)

      await expect(account.quoteSendTransaction({ }))
        .rejects.toThrow('The wallet must be connected to ton center to quote send transaction operations.')
    })
  })

  describe('quoteTransfer', () => {
    test('should successfully quote a transaction for an unitialized account', async () => {
      const TRANSFER = {
        token: testToken.address.toString(),
        recipient: 'UQAMM7wsXH_0T7aLFJvyD1RS_KBSt6AqGV8c4i_2PUMscnoY',
        amount: 1_000
      }

      const result = await account.quoteTransfer(TRANSFER)

      expect(result).toEqual({ fee: UNINITIALIZED_ACCOUNT_FEE })
    })

    test('should successfully quote a transaction for an active account', async () => {
      const TRANSFER = {
        token: testToken.address.toString(),
        recipient: 'UQAMM7wsXH_0T7aLFJvyD1RS_KBSt6AqGV8c4i_2PUMscnoY',
        amount: 1_000
      }

      await sendTonsTo(ACCOUNT.address, INITIAL_BALANCE, { init: account._wallet.init })

      const result = await account.quoteTransfer(TRANSFER)

      expect(result).toEqual({ fee: ACTIVE_ACCOUNT_FEE })
    })

    test('should throw if the jetton master reports a contract that is not the account\'s jetton wallet', async () => {
      await sendTonsTo(ACCOUNT.address, INITIAL_BALANCE, { init: account._wallet.init })

      const tonClient = account._tonClient
      const runMethod = tonClient.runMethod.bind(tonClient)

      jest.spyOn(tonClient, 'runMethod').mockImplementation(async (target, name, stack) => {
        if (name === 'get_wallet_address') {
          return { stack: new TupleReader([{ type: 'slice', cell: beginCell().storeAddress(account._wallet.address).endCell() }]) }
        }

        return runMethod(target, name, stack)
      })

      await sendTestTokensTo(ACCOUNT.address, INITIAL_TOKEN_BALANCE)

      await expect(account.quoteTransfer({
        token: testToken.address.toString(),
        recipient: 'UQAMM7wsXH_0T7aLFJvyD1RS_KBSt6AqGV8c4i_2PUMscnoY',
        amount: 1_000
      })).rejects.toThrow('The jetton master returned an invalid jetton wallet address.')
    })

    test('should throw if the account is not connected to ton center', async () => {
      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey)

      await expect(account.quoteTransfer({ }))
        .rejects.toThrow('The wallet must be connected to ton center to quote transfer operations.')
    })
  })

  describe('getTransactionReceipt', () => {
    const MESSAGE_HASH = 'e3dafa8c96cee59affae9a9ce1c1ac0661ba2b041bee6b46fd188f61ee70582a'

    async function sendTransaction (to, value) {
      const { isBounceable } = Address.parseFriendly(to)

      const message = internal({
        to,
        value: fromNano(value),
        bounce: isBounceable,
        body: 'Transfer'
      })

      const transfer = await account._contract.createTransfer({
        seqno: 0,
        secretKey: ACCOUNT.keyPair.privateKey,
        sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
        messages: [message]
      })

      await account._contract.send(transfer)

      return blockchain.lastTransaction.hash()
    }

    test('should return the correct transaction receipt for the given hash', async () => {
      await sendTonsTo(ACCOUNT.address, INITIAL_BALANCE, { init: account._wallet.init })

      const BOUNCEABLE_ADDRESS = Address.parse(ACCOUNT.address).toString()

      const hash = await sendTransaction('EQBP4mzpDIywL1SV-Wp9ZuBBlzprR9eXQgSYGEXiUEHm7yYF', 100_000)

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          transactions: [{
            hash: hash.toString('hex')
          }]
        })
      })

      const receipt = await account.getTransactionReceipt(MESSAGE_HASH)

      expect(global.fetch).toHaveBeenCalledWith(`https://toncenter.com/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`)

      expect(receipt.hash()).toBe(hash)

      expect(receipt.inMessage.info.src.toString()).toBe(BOUNCEABLE_ADDRESS)
      expect(receipt.inMessage.info.dest.toString()).toBe('EQBP4mzpDIywL1SV-Wp9ZuBBlzprR9eXQgSYGEXiUEHm7yYF')
      expect(receipt.inMessage.info.value.coins).toBe(100_000n)
    })

    test('should return null if the transaction has not been included in a block yet', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          transactions: []
        })
      })

      const receipt = await account.getTransactionReceipt(MESSAGE_HASH)

      expect(global.fetch).toHaveBeenCalledWith(`https://toncenter.com/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`)

      expect(receipt).toBe(null)
    })

    test('should return the requested transaction when the account has newer and older ones', async () => {
      const transactions = await createAccountTransactions()
      const [, requested] = transactions

      const httpAdapter = jest.fn(createTonCenterAdapter(transactions))
      const tonClient = new TonClient({ endpoint: TON_CENTER_URL, httpAdapter })
      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey, { tonClient })

      mockTransactionByMessage(requested)

      const receipt = await account.getTransactionReceipt(MESSAGE_HASH)

      expect(global.fetch).toHaveBeenCalledWith(`https://dummy-ton-center.url/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`)

      expect(httpAdapter).toHaveBeenCalledTimes(1)
      expect(JSON.parse(httpAdapter.mock.calls[0][0].data).params).toEqual({
        address: ACCOUNT.rawAddress,
        limit: 1,
        lt: requested.lt.toString(),
        hash: requested.hash().toString('hex'),
        archival: true
      })

      expect(receipt.hash()).toEqual(requested.hash())
    })
  })

  describe('getTransaction', () => {
    const MESSAGE_HASH = 'e3dafa8c96cee59affae9a9ce1c1ac0661ba2b041bee6b46fd188f61ee70582a'

    async function sendTransaction (to, value) {
      const { isBounceable } = Address.parseFriendly(to)

      const message = internal({
        to,
        value: fromNano(value),
        bounce: isBounceable,
        body: 'Transfer'
      })

      const transfer = await account._contract.createTransfer({
        seqno: 0,
        secretKey: ACCOUNT.keyPair.privateKey,
        sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
        messages: [message]
      })

      const result = await account._contract.send(transfer)

      return result.transactions[0].hash()
    }

    test('should throw NoSuchElementError if the transaction is not known', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ transactions: [] })
      })

      await expect(account.getTransaction(MESSAGE_HASH)).rejects.toThrow(NoSuchElementError)
    })

    test('should report confirmed for a committed but not-yet-referenced transaction', async () => {
      await sendTonsTo(ACCOUNT.address, INITIAL_BALANCE, { init: account._wallet.init })

      const hash = await sendTransaction('EQBP4mzpDIywL1SV-Wp9ZuBBlzprR9eXQgSYGEXiUEHm7yYF', 100_000)

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          transactions: [{ hash: hash.toString('hex') }]
        })
      })

      const info = await account.getTransaction(MESSAGE_HASH)

      expect(info.hash).toBe(MESSAGE_HASH)
      expect(info.finality).toBe('confirmed')
      expect(info.success).toBe(true)
      expect(info.block).toBeUndefined()
      expect(typeof info.fee).toBe('bigint')
      expect(info.transaction.hash()).toBe(hash)
    })

    test('should report final once referenced by a masterchain block', async () => {
      await sendTonsTo(ACCOUNT.address, INITIAL_BALANCE, { init: account._wallet.init })

      const hash = await sendTransaction('EQBP4mzpDIywL1SV-Wp9ZuBBlzprR9eXQgSYGEXiUEHm7yYF', 100_000)

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          transactions: [{ hash: hash.toString('hex'), mc_block_seqno: 12345 }]
        })
      })

      const info = await account.getTransaction(MESSAGE_HASH)

      expect(info.finality).toBe('final')
      expect(info.block).toBe(12345)
      expect(info.success).toBe(true)
    })

    test('should report failure when the action phase skipped the send', async () => {
      // Each elapsed second adds storage fees, so pin the clock to keep the fee exact.
      blockchain.now = Math.floor(Date.now() / 1_000)

      await sendTonsTo(ACCOUNT.address, INITIAL_BALANCE, { init: account._wallet.init })

      const hash = await sendTransaction('EQBP4mzpDIywL1SV-Wp9ZuBBlzprR9eXQgSYGEXiUEHm7yYF', INITIAL_BALANCE * 100n)

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          transactions: [{ hash: hash.toString('hex'), mc_block_seqno: 12345 }]
        })
      })

      const info = await account.getTransaction(MESSAGE_HASH)

      expect(global.fetch).toHaveBeenCalledWith(`https://toncenter.com/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`)

      expect(info.hash).toBe(MESSAGE_HASH)
      expect(info.finality).toBe('final')
      expect(info.block).toBe(12345)
      expect(info.success).toBe(false)
      expect(info.fee).toBe(2_719_600n)
      expect(info.transaction.hash()).toBe(hash)
      expect(info.transaction.description.actionPhase.skippedActions).toBe(1)
    })

    test('should throw on a non-OK TON Center response instead of reporting the transaction as not found', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 429,
        json: () => Promise.resolve({})
      })

      await expect(account.getTransaction(MESSAGE_HASH)).rejects.toThrow('TON Center request failed with status 429.')
    })

    test('should return the requested transaction when the account has newer and older ones', async () => {
      const transactions = await createAccountTransactions()
      const [, requested] = transactions

      const httpAdapter = jest.fn(createTonCenterAdapter(transactions))
      const tonClient = new TonClient({ endpoint: TON_CENTER_URL, httpAdapter })
      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey, { tonClient })

      mockTransactionByMessage(requested, { mc_block_seqno: 12345 })

      const { transaction, ...info } = await account.getTransaction(MESSAGE_HASH)

      expect(global.fetch).toHaveBeenCalledWith(`https://dummy-ton-center.url/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`)

      expect(httpAdapter).toHaveBeenCalledTimes(1)
      expect(JSON.parse(httpAdapter.mock.calls[0][0].data).params).toEqual({
        address: ACCOUNT.rawAddress,
        limit: 1,
        lt: requested.lt.toString(),
        hash: requested.hash().toString('hex'),
        archival: true
      })

      expect(transaction.hash()).toEqual(requested.hash())
      expect(info).toEqual({
        hash: MESSAGE_HASH,
        finality: 'final',
        success: true,
        block: 12345,
        fee: requested.totalFees.coins
      })
    })

    test('should return the requested transaction when a client fails and the next one answers', async () => {
      const transactions = await createAccountTransactions()
      const [, requested] = transactions

      const failingAdapter = jest.fn().mockRejectedValue(new Error('Request failed with status code 429'))
      const httpAdapter = jest.fn(createTonCenterAdapter(transactions))

      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey, {
        tonClient: [
          new TonClient({ endpoint: TON_CENTER_URL, httpAdapter: failingAdapter }),
          new TonClient({ endpoint: TON_CENTER_URL, httpAdapter })
        ]
      })

      mockTransactionByMessage(requested)

      const { transaction } = await account.getTransaction(MESSAGE_HASH)

      expect(global.fetch).toHaveBeenCalledWith(`https://dummy-ton-center.url/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`)

      for (const adapter of [failingAdapter, httpAdapter]) {
        expect(adapter).toHaveBeenCalledTimes(1)
        expect(JSON.parse(adapter.mock.calls[0][0].data).params).toEqual({
          address: ACCOUNT.rawAddress,
          limit: 1,
          lt: requested.lt.toString(),
          hash: requested.hash().toString('hex'),
          archival: true
        })
      }

      expect(transaction.hash()).toEqual(requested.hash())
    })
  })

  describe('TON Center api key', () => {
    const MESSAGE_HASH = 'e3dafa8c96cee59affae9a9ce1c1ac0661ba2b041bee6b46fd188f61ee70582a'

    test('should send the configured secret key as X-Api-Key header for a single config', async () => {
      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey, {
        tonClient: { url: 'https://toncenter.com/api/v2/jsonRPC', secretKey: 'single-client-key' }
      })

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ transactions: [] })
      })

      const receipt = await account.getTransactionReceipt(MESSAGE_HASH)

      expect(receipt).toBe(null)

      expect(global.fetch).toHaveBeenCalledWith(
        `https://toncenter.com/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`,
        { headers: { 'X-Api-Key': 'single-client-key' } }
      )
    })

    test('should send the configured api key of a TonClient instance', async () => {
      const tonClient = new TonClient({ endpoint: 'https://toncenter.com/api/v2/jsonRPC', apiKey: 'instance-key' })
      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey, { tonClient })

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ transactions: [] })
      })

      const receipt = await account.getTransactionReceipt(MESSAGE_HASH)

      expect(receipt).toBe(null)

      expect(global.fetch).toHaveBeenCalledWith(
        `https://toncenter.com/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`,
        { headers: { 'X-Api-Key': 'instance-key' } }
      )
    })

    test('should pair each client url with its own api key in a failover list', async () => {
      const transactions = await createAccountTransactions()
      const [, requested] = transactions

      const failingAdapter = jest.fn().mockRejectedValue(new Error('Request failed with status code 429'))
      const httpAdapter = jest.fn(createTonCenterAdapter(transactions))

      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey, {
        tonClient: [
          new TonClient({ endpoint: 'https://first-ton-center.url/api/v2/jsonRPC', apiKey: 'first-key', httpAdapter: failingAdapter }),
          new TonClient({ endpoint: 'https://second-ton-center.url/api/v2/jsonRPC', apiKey: 'second-key', httpAdapter })
        ]
      })

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          transactions: [{
            account: ACCOUNT.rawAddress,
            lt: requested.lt.toString(),
            hash: requested.hash().toString('base64')
          }]
        })
      })
      global.fetch = fetchMock

      await account.getTransaction(MESSAGE_HASH)

      expect(fetchMock).toHaveBeenNthCalledWith(1,
        `https://first-ton-center.url/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`,
        { headers: { 'X-Api-Key': 'first-key' } }
      )

      await account.getTransaction(MESSAGE_HASH)

      expect(fetchMock).toHaveBeenNthCalledWith(2,
        `https://second-ton-center.url/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`,
        { headers: { 'X-Api-Key': 'second-key' } }
      )
    })

    test('should not send the api key to the default ton center if the configured url is not valid', async () => {
      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey, {
        tonClient: { url: 'my-provider.url/api/v2/jsonRPC', secretKey: 'my-provider-key' }
      })

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ transactions: [] })
      })

      await account.getTransactionReceipt(MESSAGE_HASH)

      expect(global.fetch).toHaveBeenCalledWith(
        `https://toncenter.com/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`
      )
    })

    test('should send the secret key of the first config in a failover list', async () => {
      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey, {
        tonClient: [
          { url: 'https://first-ton-center.url/api/v2/jsonRPC', secretKey: 'first-key' },
          { url: 'https://second-ton-center.url/api/v2/jsonRPC', secretKey: 'second-key' }
        ]
      })

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ transactions: [] })
      })

      await account.getTransactionReceipt(MESSAGE_HASH)

      expect(global.fetch).toHaveBeenCalledWith(
        `https://first-ton-center.url/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`,
        { headers: { 'X-Api-Key': 'first-key' } }
      )
    })

    test('should not send the first api key after failing over to a client without one', async () => {
      const transactions = await createAccountTransactions()

      const failingAdapter = jest.fn().mockRejectedValue(new Error('Request failed with status code 429'))
      const httpAdapter = jest.fn(createTonCenterAdapter(transactions))

      const account = new WalletAccountReadOnlyTon(ACCOUNT.keyPair.publicKey, {
        tonClient: [
          new TonClient({ endpoint: 'https://first-ton-center.url/api/v2/jsonRPC', apiKey: 'first-key', httpAdapter: failingAdapter }),
          new TonClient({ endpoint: 'https://second-ton-center.url/api/v2/jsonRPC', httpAdapter })
        ]
      })

      mockTransactionByMessage(transactions[1])

      await account.getTransaction(MESSAGE_HASH)
      await account.getTransaction(MESSAGE_HASH)

      expect(global.fetch).toHaveBeenNthCalledWith(2,
        `https://second-ton-center.url/api/v3/transactionsByMessage?body_hash=${MESSAGE_HASH}&limit=1`
      )
    })
  })

  describe('verify', () => {
    const MESSAGE = 'Dummy message to sign.'

    const SIGNATURE = 'adeb9a3d83a275f8ff385ac93731d6b19f9f0a1a3354e29503a5748be829b463414a2698f91d90f4ec40b4281957f2b3104e167681bc215a70e99768305de405'

    test('should return true for a valid signature', async () => {
      const result = await account.verify(MESSAGE, SIGNATURE)

      expect(result).toBe(true)
    })

    test('should return false for an invalid signature', async () => {
      const result = await account.verify('Another message.', SIGNATURE)

      expect(result).toBe(false)
    })

    test('should throw on a malformed signature', async () => {
      await expect(account.verify(MESSAGE, 'A bad signature'))
        .rejects.toThrow('bad signature size')
    })
  })
})
