import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'

import { Address, beginCell, fromNano, internal, SendMode, TupleReader } from '@ton/ton'
import { signVerify } from '@ton/crypto'
import { JettonMinter } from '@ton-community/assets-sdk'

import * as bip39 from 'bip39'

import HDKey from 'micro-key-producer/slip10.js'

import BlockchainWithLogs from './blockchain-with-logs.js'
import FakeTonClient, { ACTIVE_ACCOUNT_FEE } from './fake-ton-client.js'

function calculateQueryId (highRandom, lowRandom) {
  const high = BigInt(Math.floor(highRandom * 0x100000000))
  const low = BigInt(Math.floor(lowRandom * 0x100000000))
  const queryId = (high << 32n) | low
  return queryId
}

function queryIdToBytes (queryId) {
  const bytes = new Uint8Array(8)
  let value = queryId

  for (let index = bytes.length - 1; index >= 0; index--) {
    bytes[index] = Number(value & 0xffn)
    value >>= 8n
  }

  return bytes
}

function mockCryptoRandomValues (...queryIds) {
  let index = 0

  globalThis.crypto.getRandomValues = jest.fn(bytes => {
    bytes.set(queryIdToBytes(queryIds[index++]))
    return bytes
  })
}

const originalCryptoGetRandomValues = globalThis.crypto.getRandomValues
function restoreCryptoGetRandomValues () {
  globalThis.crypto.getRandomValues = originalCryptoGetRandomValues
}

const originalDateNow = Date.now
function restoreDateNow () {
  global.Date.now = originalDateNow
}

// Manually builds a signed v5r1 transfer cell using the TON SDK directly,
// without relying on the account's `signTransaction` method.
async function buildSignedTransferCell (account, { to, value }) {
  const { isBounceable } = Address.parseFriendly(to)

  const message = internal({
    to,
    value: fromNano(value),
    bounce: isBounceable,
    body: ''
  })

  const seqno = await account._contract.getSeqno()

  return account._contract.createTransfer({
    secretKey: account._keyPair.secretKey,
    sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
    messages: [message],
    seqno
  })
}

// The ton center receives a transfer for every fee estimate. None of them may be one it could broadcast.
async function expectOnlyUnsignedEstimates (account, estimate) {
  expect(estimate).toHaveBeenCalled()

  for (const [, { body }] of estimate.mock.calls) {
    await expect(account._contract.send(body))
      .rejects.toThrow('External message not accepted by smart contract')
  }
}

const { WalletAccountReadOnlyTon, WalletAccountTon } = await import('../index.js')

const SEED_PHRASE = 'cook voyage document eight skate token alien guide drink uncle term abuse'
const INVALID_SEED_PHRASE = 'invalid seed phrase'
const SEED = bip39.mnemonicToSeedSync(SEED_PHRASE)

const PUBLIC_KEY = 'f2ade24192b5a0fba669da730d105088a3a848519f43b27f24bdd8395eb26b8f'
const PRIVATE_KEY = '904a9fec5f3e5bea8f1b4c5180828843e6acd58c198967fd56b4159b44b5a68ef2ade24192b5a0fba669da730d105088a3a848519f43b27f24bdd8395eb26b8f'

const ACCOUNT = {
  path: "m/44'/607'/0'/0/0",
  address: 'UQAvTZZjLwb1qnnuP1szbILyQyZT2zpSRX_Bw-fh4O9QojNi',
  keyPair: {
    publicKey: Buffer.from(PUBLIC_KEY, 'hex'),
    privateKey: Buffer.from(PRIVATE_KEY, 'hex')
  }
}

const RECIPIENT = {
  index: 1,
  path: "m/44'/607'/0'/0/1",
  address: 'UQCKSPZPsdyq3FRW9SHtRNY1Ni6qCNbTErQLHUpytJFej_vG'
}

const TREASURY_BALANCE = 1_000_000_000_000n

const INITIAL_BALANCE = 1_000_000_000n
const INITIAL_TOKEN_BALANCE = 100_000n

async function deployTestToken(blockchain, deployer) {
  const jettonMinter = JettonMinter.createFromConfig({
    admin: deployer.address,
    content: beginCell().storeStringTail('TestToken').endCell()
  })

  const testToken = blockchain.openContract(jettonMinter)

  await testToken.sendDeploy(deployer.getSender())

  return testToken
}

describe('WalletAccountTon', () => {
  let blockchain, treasury, testToken, tonClient, account, recipient

  async function sendTonsTo (to, value, options = { }) {
    await treasury.send({ to: Address.parse(to), value, init: options.init })
  }

  async function sendTestTokensTo (to, value) {
    await testToken.sendMint(treasury.getSender(), Address.parse(to), value)
  }

  beforeEach(async () => {
    blockchain = await BlockchainWithLogs.create()
    treasury = await blockchain.treasury('treasury', { balance: TREASURY_BALANCE })
    testToken = await deployTestToken(blockchain, treasury)

    tonClient = new FakeTonClient(blockchain)
    account = new WalletAccountTon(SEED_PHRASE, "0'/0/0", { tonClient })
    recipient = new WalletAccountTon(SEED_PHRASE, "0'/0/1", { tonClient })

    await sendTonsTo(ACCOUNT.address, INITIAL_BALANCE, { init: account._wallet.init })

    await sendTonsTo(RECIPIENT.address, INITIAL_BALANCE, { init: recipient._wallet.init })

    await sendTestTokensTo(ACCOUNT.address, INITIAL_TOKEN_BALANCE)
  })

  afterEach(() => {
    account.dispose()
    restoreCryptoGetRandomValues()
    restoreDateNow()
  })

  describe('constructor', () => {
    test('should successfully initialize an account for the given seed phrase and path', async () => {
      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0")

      expect(account.path).toBe(ACCOUNT.path)

      expect(account.keyPair).toEqual({
        privateKey: new Uint8Array(ACCOUNT.keyPair.privateKey),
        publicKey: new Uint8Array(ACCOUNT.keyPair.publicKey)
      })
    })

    test('should successfully initialize an account for the given seed and path', async () => {
      const account = new WalletAccountTon(SEED, "0'/0/0")

      expect(account.path).toBe(ACCOUNT.path)

      expect(account.keyPair).toEqual({
        privateKey: new Uint8Array(ACCOUNT.keyPair.privateKey),
        publicKey: new Uint8Array(ACCOUNT.keyPair.publicKey)
      })
    })

    test('should throw if the seed phrase is invalid', () => {
      // eslint-disable-next-line no-new
      expect(() => { new WalletAccountTon(INVALID_SEED_PHRASE, "0'/0/0") })
        .toThrow('The seed phrase is invalid.')
    })

    test('should throw if the path is invalid', () => {
      // eslint-disable-next-line no-new
      expect(() => { new WalletAccountTon(SEED_PHRASE, "a'/b/c") })
        .toThrow('Invalid child index: a\'')
    })

    describe('key material', () => {
      const ZERO = new Uint8Array(32)

      let fromMasterSeed, deriveChild

      beforeEach(() => {
        fromMasterSeed = jest.spyOn(HDKey, 'fromMasterSeed')
        deriveChild = jest.spyOn(HDKey.prototype, 'deriveChild')
      })

      afterEach(() => {
        fromMasterSeed.mockRestore()
        deriveChild.mockRestore()
      })

      function expectWipedNodes (count) {
        const nodes = [...fromMasterSeed.mock.results, ...deriveChild.mock.results].map(({ value }) => value)

        expect(nodes).toHaveLength(count)
        for (const node of nodes) {
          expect(node.privateKey).toEqual(ZERO)
          expect(node.chainCode).toEqual(ZERO)
        }
      }

      test('should wipe every node and the seed created from a seed phrase', () => {
        const { keyPair } = new WalletAccountTon(SEED_PHRASE, "0'/0/0")

        expectWipedNodes(6)
        expect(fromMasterSeed.mock.calls[0][0].every(byte => byte === 0)).toBe(true)
        expect(keyPair.privateKey).toEqual(new Uint8Array(ACCOUNT.keyPair.privateKey))
      })

      test('should wipe every node and the seed when a derivation step throws', () => {
        // eslint-disable-next-line no-new
        expect(() => { new WalletAccountTon(SEED_PHRASE, "0'/b/c") })
          .toThrow('Invalid child index: b')

        expectWipedNodes(4)
        expect(fromMasterSeed.mock.calls[0][0].every(byte => byte === 0)).toBe(true)
      })

      test('should not touch a caller-supplied seed', () => {
        const seed = Uint8Array.from(SEED)

        // eslint-disable-next-line no-new
        new WalletAccountTon(seed, "0'/0/0")

        expect(seed).toEqual(Uint8Array.from(SEED))
      })
    })
  })

  describe('sign', () => {
    const MESSAGE = 'Dummy message to sign.'

    const EXPECTED_SIGNATURE = 'adeb9a3d83a275f8ff385ac93731d6b19f9f0a1a3354e29503a5748be829b463414a2698f91d90f4ec40b4281957f2b3104e167681bc215a70e99768305de405'

    test('should return the correct signature', async () => {
      const signature = await account.sign(MESSAGE)

      expect(signature).toBe(EXPECTED_SIGNATURE)
    })

    test('should domain-separate message signatures from raw transaction authorization bytes', async () => {
      const transactionHash = Buffer.alloc(32, 0x42)
      const signature = await account.sign(transactionHash)
      const signatureBytes = Buffer.from(signature, 'hex')

      expect(signVerify(transactionHash, signatureBytes, account.keyPair.publicKey)).toBe(false)
      await expect(account.verify(transactionHash, signature)).resolves.toBe(true)
    })
  })


  describe('sendTransaction', () => {
    test('should successfully send a transaction', async () => {
      global.Date.now = jest.fn(() => 3_000_000_000_000)
      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000
      }

      const { hash, fee } = await account.sendTransaction(TRANSACTION)

      expect(blockchain.transactions).toHaveTransaction({
        from: account._wallet.address,
        to: recipient._wallet.address,
        value: 1_000_000n,
        success: true
      })

      expect(hash).toBe('8d97d8f900c25b88e4e73f6e40a048761d9cae30f14c177c8c7f5af97305cc99')

      expect(fee).toBe(ACTIVE_ACCOUNT_FEE)
    })

    test('should send a base64 BoC string body as the raw message body', async () => {
      const body = beginCell()
        .storeUint(0xdeadbeef, 32)
        .endCell()

      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000,
        body: body.toBoc().toString('base64')
      }

      await account.sendTransaction(TRANSACTION)

      expect(blockchain.transactions).toHaveTransaction({
        from: account._wallet.address,
        to: recipient._wallet.address,
        body,
        success: true
      })
    })

    test('should send a cell body as the raw message body', async () => {
      const body = beginCell()
        .storeUint(0xdeadbeef, 32)
        .endCell()

      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000,
        body
      }

      await account.sendTransaction(TRANSACTION)

      expect(blockchain.transactions).toHaveTransaction({
        from: account._wallet.address,
        to: recipient._wallet.address,
        body,
        success: true
      })
    })

    test('should send a plain string body as a text comment', async () => {
      const COMMENT = 'Dummy text comment.'

      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000,
        body: COMMENT
      }

      await account.sendTransaction(TRANSACTION)

      expect(blockchain.transactions).toHaveTransaction({
        from: account._wallet.address,
        to: recipient._wallet.address,
        body: beginCell()
          .storeUint(0, 32)
          .storeStringTail(COMMENT)
          .endCell(),
        success: true
      })
    })

    test('should send a base64-looking string without the BoC magic prefix as a text comment', async () => {
      const COMMENT = 'dGVzdCBjb21tZW50'

      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000,
        body: COMMENT
      }

      await account.sendTransaction(TRANSACTION)

      expect(blockchain.transactions).toHaveTransaction({
        from: account._wallet.address,
        to: recipient._wallet.address,
        body: beginCell()
          .storeUint(0, 32)
          .storeStringTail(COMMENT)
          .endCell(),
        success: true
      })
    })

    test('should throw on a broken BoC body instead of sending it as a text comment', async () => {
      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000,
        body: 'te6cckEBAQEAAgAAAA'
      }

      const transactionCount = blockchain.transactions.length

      await expect(account.sendTransaction(TRANSACTION)).rejects.toThrow(/out of bounds/)

      expect(blockchain.transactions).toHaveLength(transactionCount)
    })

    test('should broadcast an already-signed transaction', async () => {
      global.Date.now = jest.fn(() => 3_000_000_000_000)
      const signedTransfer = await buildSignedTransferCell(account, {
        to: RECIPIENT.address,
        value: 1_000_000
      })

      const { hash, fee } = await account.sendTransaction(signedTransfer)

      expect(blockchain.transactions).toHaveTransaction({
        from: account._wallet.address,
        to: recipient._wallet.address,
        value: 1_000_000n,
        success: true
      })

      expect(hash).toBe('8d97d8f900c25b88e4e73f6e40a048761d9cae30f14c177c8c7f5af97305cc99')

      expect(fee).toBe(ACTIVE_ACCOUNT_FEE)
    })

    test('should successfully send a transaction that overrides bounceability', async () => {
      global.Date.now = jest.fn(() => 3_000_000_000_000)
      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000,
        bounceable: true
      }

      const { hash, fee } = await account.sendTransaction(TRANSACTION)

      expect(blockchain.transactions).toHaveTransaction({
        from: account._wallet.address,
        to: recipient._wallet.address,
        value: 1_000_000n,
        inMessageBounceable: true,
        success: true
      })

      expect(hash).toBe('41b6fd94ac8dbb2c0b3f5f9b82cb10628e638080992ba6df9d32960d86bc1aad')

      expect(fee).toBe(ACTIVE_ACCOUNT_FEE)
    })

    test('should generate unique hashes for identical transactions (seqno in transfer ensures uniqueness)', async () => {
      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000
      }

      global.Date.now = jest.fn(() => 3_000_000_000_000)
      const result1 = await account.sendTransaction(TRANSACTION)
      const result2 = await account.sendTransaction(TRANSACTION)
      const result3 = await account.sendTransaction(TRANSACTION)

      expect(result1.hash).toBe('8d97d8f900c25b88e4e73f6e40a048761d9cae30f14c177c8c7f5af97305cc99')
      expect(result2.hash).toBe('37eea3745d012fd0b687676517e87bafe0ae6933afb4c4aaa65bc098812237ca')
      expect(result3.hash).toBe('02540de8ae0b1e499a46b7c5ec733bedcacaa2bf426570d29c4ae25a14eca588')
    })

    test('should throw if transaction fee exceeds the transaction max fee configuration', async () => {
      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000
      }

      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0", {
        tonClient,
        transactionMaxFee: 0
      })

      await expect(account.sendTransaction(TRANSACTION))
        .rejects.toThrow('Exceeded maximum fee cost for transaction operation.')
    })

    test('should not sign the transaction if its fee exceeds the transaction max fee configuration', async () => {
      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0", {
        tonClient,
        transactionMaxFee: 0
      })

      const estimate = jest.spyOn(tonClient, 'estimateExternalMessageFee')

      await expect(account.sendTransaction({ to: RECIPIENT.address, value: 1_000_000 }))
        .rejects.toThrow('Exceeded maximum fee cost for transaction operation.')

      await expectOnlyUnsignedEstimates(account, estimate)
    })

    test('should allow a fee exactly equal to transactionMaxFee', async () => {
      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000
      }

      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0", {
        tonClient,
        transactionMaxFee: ACTIVE_ACCOUNT_FEE
      })

      const result = await account.sendTransaction(TRANSACTION)

      expect(result).toHaveProperty('hash')
    })

    test('should allow a fee below transactionMaxFee', async () => {
      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000
      }

      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0", {
        tonClient,
        transactionMaxFee: ACTIVE_ACCOUNT_FEE + 1n
      })

      const result = await account.sendTransaction(TRANSACTION)

      expect(result).toHaveProperty('hash')
    })

    test('should throw if the account is not connected to the ton center', async () => {
      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0")

      await expect(account.sendTransaction({ }))
        .rejects.toThrow('The wallet must be connected to ton center to send transactions.')
    })
  })

  describe('quoteSendTransaction', () => {
    test('should quote an already-signed transaction without broadcasting', async () => {
      const signedTransfer = await buildSignedTransferCell(account, {
        to: RECIPIENT.address,
        value: 1_000_000
      })

      const { fee } = await account.quoteSendTransaction(signedTransfer)

      expect(fee).toBe(ACTIVE_ACCOUNT_FEE)

      expect(blockchain.transactions).not.toHaveTransaction({
        from: account._wallet.address,
        to: recipient._wallet.address
      })
    })

    test('should quote a transaction without signing it', async () => {
      const estimate = jest.spyOn(tonClient, 'estimateExternalMessageFee')

      const { fee } = await account.quoteSendTransaction({ to: RECIPIENT.address, value: 1_000_000 })

      expect(fee).toBe(ACTIVE_ACCOUNT_FEE)

      await expectOnlyUnsignedEstimates(account, estimate)
    })
  })

  describe('signTransaction', () => {
    test('should sign a transaction and return the signed transfer cell without broadcasting', async () => {
      global.Date.now = jest.fn(() => 3_000_000_000_000)
      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000
      }

      const signedTransfer = await account.signTransaction(TRANSACTION)

      expect(signedTransfer.hash().toString('hex')).toBe('8d97d8f900c25b88e4e73f6e40a048761d9cae30f14c177c8c7f5af97305cc99')

      expect(blockchain.transactions).not.toHaveTransaction({
        from: account._wallet.address,
        to: recipient._wallet.address
      })
    })

    test('should throw if transaction fee exceeds the transaction max fee configuration', async () => {
      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000
      }

      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0", {
        tonClient,
        transactionMaxFee: 0
      })

      await expect(account.signTransaction(TRANSACTION))
        .rejects.toThrow('Exceeded maximum fee cost for transaction operation.')
    })

    test('should not sign the transaction if its fee exceeds the transaction max fee configuration', async () => {
      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0", {
        tonClient,
        transactionMaxFee: 0
      })

      const estimate = jest.spyOn(tonClient, 'estimateExternalMessageFee')

      await expect(account.signTransaction({ to: RECIPIENT.address, value: 1_000_000 }))
        .rejects.toThrow('Exceeded maximum fee cost for transaction operation.')

      await expectOnlyUnsignedEstimates(account, estimate)
    })

    test('should allow a fee exactly equal to transactionMaxFee', async () => {
      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000
      }

      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0", {
        tonClient,
        transactionMaxFee: ACTIVE_ACCOUNT_FEE
      })

      const signedTransfer = await account.signTransaction(TRANSACTION)

      expect(signedTransfer).toBeTruthy()
    })

    test('should allow a fee below transactionMaxFee', async () => {
      const TRANSACTION = {
        to: RECIPIENT.address,
        value: 1_000_000
      }

      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0", {
        tonClient,
        transactionMaxFee: ACTIVE_ACCOUNT_FEE + 1n
      })

      const signedTransfer = await account.signTransaction(TRANSACTION)

      expect(signedTransfer).toBeTruthy()
    })

    test('should throw if the account is not connected to the ton center', async () => {
      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0")

      await expect(account.signTransaction({ }))
        .rejects.toThrow('The wallet must be connected to ton center to sign transactions.')
    })
  })

  describe('transfer', () => {
    test('should successfully transfer tokens', async () => {
      blockchain.now = Math.floor(originalDateNow() / 1000)
      global.Date.now = jest.fn(() => 3_000_000_000_000)
      const TRANSFER = {
        token: testToken.address.toString(),
        recipient: RECIPIENT.address,
        amount: 1_000
      }

      const expectedQueryId = calculateQueryId(0.5, 0.25)
      mockCryptoRandomValues(expectedQueryId)

      const { hash, fee } = await account.transfer(TRANSFER)

      const accountJettonWalletAddress = await testToken.getWalletAddress(account._wallet.address)

      const recipientJettonWalletAddress = await testToken.getWalletAddress(Address.parse(TRANSFER.recipient))

      const internalTransferBody = beginCell()
        .storeUint(0x0f8a7ea5, 32)
        .storeUint(expectedQueryId, 64)
        .storeCoins(TRANSFER.amount)
        .storeAddress(recipient._wallet.address)
        .storeAddress(account._wallet.address)
        .storeBit(false)
        .storeCoins(1n)
        .storeMaybeRef(null)
        .endCell()

      expect(blockchain.transactions).toHaveTransaction({
        from: account._wallet.address,
        to: accountJettonWalletAddress,
        body: internalTransferBody,
        success: true
      })

      expect(blockchain.transactions).toHaveTransaction({
        from: accountJettonWalletAddress,
        to: recipientJettonWalletAddress,
        success: true
      })

      expect(hash).toBe('83f33795d7c83c2bd3373e76ac4f7096533fde525386403bb4ddebfc0d77101d')

      expect(fee).toBe(ACTIVE_ACCOUNT_FEE)
    })

    describe('when the jetton master reports a jetton wallet that is not the account\'s', () => {
      const TRANSFER = () => ({
        token: testToken.address.toString(),
        recipient: RECIPIENT.address,
        amount: 1_000
      })

      function reportJettonWallet (address) {
        const runMethod = tonClient.runMethod.bind(tonClient)

        jest.spyOn(tonClient, 'runMethod').mockImplementation(async (target, name, stack) => {
          if (name === 'get_wallet_address') {
            return { stack: new TupleReader([{ type: 'slice', cell: beginCell().storeAddress(address).endCell() }]) }
          }

          return runMethod(target, name, stack)
        })
      }

      async function deployOtherToken () {
        const otherToken = blockchain.openContract(JettonMinter.createFromConfig({
          admin: treasury.address,
          content: beginCell().storeStringTail('OtherToken').endCell()
        }))

        await otherToken.sendDeploy(treasury.getSender())

        return otherToken
      }

      test.each([
        ['an address with no contract deployed', 'The account has no jetton wallet deployed for this token.', async () => {
          return await testToken.getWalletAddress(recipient._wallet.address)
        }],
        ['a contract that is not a jetton wallet', 'The jetton master returned an invalid jetton wallet address.', async () => {
          return account._wallet.address
        }],
        ['the jetton wallet of another account', 'The jetton master returned an invalid jetton wallet address.', async () => {
          await sendTestTokensTo(RECIPIENT.address, INITIAL_TOKEN_BALANCE)

          return await testToken.getWalletAddress(recipient._wallet.address)
        }],
        ['the account\'s jetton wallet of another token', 'The jetton master returned an invalid jetton wallet address.', async () => {
          const otherToken = await deployOtherToken()

          await otherToken.sendMint(treasury.getSender(), account._wallet.address, INITIAL_TOKEN_BALANCE)

          return await otherToken.getWalletAddress(account._wallet.address)
        }]
      ])('should not transfer to %s', async (_, message, getReportedAddress) => {
        reportJettonWallet(await getReportedAddress())

        const transactionsCount = blockchain.transactions.length

        await expect(account.transfer(TRANSFER())).rejects.toThrow(message)

        expect(blockchain.transactions).toHaveLength(transactionsCount)
      })
    })

    describe('when the jetton wallet code is stored as a library cell', () => {
      async function getLibraryCell () {
        const jettonWalletAddress = await testToken.getWalletAddress(account._wallet.address)
        const contract = await blockchain.getContract(jettonWalletAddress)

        return beginCell().storeUint(2, 8).storeBuffer(contract.accountState.state.code.hash()).endCell({ exotic: true })
      }

      test('should transfer if the jetton master reports the code as a library cell', async () => {
        const libraryCell = await getLibraryCell()
        const runMethod = tonClient.runMethod.bind(tonClient)

        jest.spyOn(tonClient, 'runMethod').mockImplementation(async (target, name, stack) => {
          if (name === 'get_jetton_data') {
            const empty = beginCell().endCell()

            return {
              stack: new TupleReader([
                { type: 'int', value: 0n },
                { type: 'int', value: 0n },
                { type: 'slice', cell: empty },
                { type: 'cell', cell: empty },
                { type: 'cell', cell: libraryCell }
              ])
            }
          }

          return runMethod(target, name, stack)
        })

        await expect(account.transfer({ token: testToken.address.toString(), recipient: RECIPIENT.address, amount: 1_000 }))
          .resolves.toBeDefined()
      })

      test('should transfer if the jetton wallet stores its code as a library cell', async () => {
        const libraryCell = await getLibraryCell()
        const getContractState = tonClient.getContractState.bind(tonClient)
        const jettonWalletAddress = await testToken.getWalletAddress(account._wallet.address)

        jest.spyOn(tonClient, 'getContractState').mockImplementation(async (address) => {
          const state = await getContractState(address)

          return address.equals(jettonWalletAddress) ? { ...state, code: libraryCell.toBoc() } : state
        })

        await expect(account.transfer({ token: testToken.address.toString(), recipient: RECIPIENT.address, amount: 1_000 }))
          .resolves.toBeDefined()
      })
    })

    test('should generate different hashes for identical token transfers (queryId ensures uniqueness)', async () => {
      const TRANSFER = {
        token: testToken.address.toString(),
        recipient: RECIPIENT.address,
        amount: 1_000
      }

      mockCryptoRandomValues(
        calculateQueryId(0.1, 0.2),
        calculateQueryId(0.3, 0.4),
        calculateQueryId(0.5, 0.6)
      )
      // Mocking Date.now would otherwise age the chain and freeze the jetton wallet.
      blockchain.now = Math.floor(originalDateNow() / 1000)
      global.Date.now = jest.fn(() => 3_000_000_000_000)

      const result1 = await account.transfer(TRANSFER)
      const result2 = await account.transfer(TRANSFER)
      const result3 = await account.transfer(TRANSFER)

      expect(result1.hash).toBe('eac205875e0366a7610963ef61579f0d5769b67d8791604afd0f032d506eda85')
      expect(result2.hash).toBe('e36b6b040ea2d435c9448fc10a114557fe9c6cf6741d6ebe1979e89dd96cb045')
      expect(result3.hash).toBe('fa4d2dbff39c89f69f8986f4d507398da99dbe44a32fdbac380267b6f1f5fa2c')
    })

    test('should throw if transfer fee exceeds the transfer max fee configuration', async () => {
      const TRANSFER = {
        token: testToken.address.toString(),
        recipient: RECIPIENT.address,
        amount: 1_000
      }

      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0", {
        tonClient,
        transferMaxFee: 0
      })

      await expect(account.transfer(TRANSFER))
        .rejects.toThrow('Exceeded maximum fee cost for transfer operations.')
    })

    test('should not sign the transfer if its fee exceeds the transfer max fee configuration', async () => {
      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0", {
        tonClient,
        transferMaxFee: 0
      })

      const estimate = jest.spyOn(tonClient, 'estimateExternalMessageFee')

      await expect(account.transfer({ token: testToken.address.toString(), recipient: RECIPIENT.address, amount: 1_000 }))
        .rejects.toThrow('Exceeded maximum fee cost for transfer operations.')

      await expectOnlyUnsignedEstimates(account, estimate)
    })

    test('should throw if the account is not connected to ton center', async () => {
      const account = new WalletAccountTon(SEED_PHRASE, "0'/0/0")

      await expect(account.transfer({ }))
        .rejects.toThrow('The wallet must be connected to ton center to transfer tokens.')
    })
  })

  describe('quoteTransfer', () => {
    test('should quote a transfer without signing it', async () => {
      const estimate = jest.spyOn(tonClient, 'estimateExternalMessageFee')

      const { fee } = await account.quoteTransfer({ token: testToken.address.toString(), recipient: RECIPIENT.address, amount: 1_000 })

      expect(fee).toBe(ACTIVE_ACCOUNT_FEE)

      await expectOnlyUnsignedEstimates(account, estimate)
    })
  })

  describe('toReadOnlyAccount', () => {
    test('should return a read-only copy of the account', async () => {
      const readOnlyAccount = await account.toReadOnlyAccount()

      expect(readOnlyAccount).toBeInstanceOf(WalletAccountReadOnlyTon)

      expect(await readOnlyAccount.getAddress()).toBe(ACCOUNT.address)
    })
  })
})
