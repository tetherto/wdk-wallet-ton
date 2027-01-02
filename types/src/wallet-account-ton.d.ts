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
export function normalizeDerivationPath(path: string): string;
/** @implements {IWalletAccount} */
export default class WalletAccountTon extends WalletAccountReadOnlyTon implements IWalletAccount<Cell> {
    /**
     * Creates a new ton wallet account.
     *
     * @param {string | Uint8Array} seed - A [BIP-39](https://github.com/bitcoin/bips/blob/master/bip-0039.mediawiki) mnemonic seed phrase, or a raw BIP-32 master seed (16-64 bytes).
     * @param {string} path - The BIP-44 derivation path (e.g. "0'/0/0").
     * @param {TonWalletConfig} [config] - The configuration object.
     */
    constructor(seed: string | Uint8Array, path: string, config?: TonWalletConfig);
    /**
     * The wallet account configuration.
     *
     * @protected
     * @type {TonWalletConfig}
     */
    protected _config: TonWalletConfig;
    /** @private */
    private _path;
    /** @private */
    private _keyPair;
    /**
     * The derivation path of this account (see [BIP-44](https://github.com/bitcoin/bips/blob/master/bip-0044.mediawiki)).
     *
     * @type {string}
     */
    get path(): string;
    /**
     * The account's key pair.
     *
     * The uint8 arrays are bound to the wallet account, so any external change will reflect to the internal representation. For this reason,
     * it's strongly recommended to treat the key pair as a read-only view of the keys. While it's still technically possible to alter their
     * content, client code should never do so.
     *
     * @type {KeyPair}
     */
    get keyPair(): KeyPair;
    /**
     * Signs a message.
     *
     * @param {string} message - The message to sign.
     * @returns {Promise<string>} The message's signature.
     */
    sign(message: string): Promise<string>;
    /**
     * Signs a transaction.
     *
     * @param {TonTransaction} tx - The transaction to sign.
     * @returns {Promise<Cell>} The signed external-message body as a TON Cell.
     * @throws {Error} If the transaction's cost exceeds the maximum transaction fee option.
     */
    signTransaction(tx: TonTransaction): Promise<Cell>;
    /**
     * Quotes the costs of a send transaction operation.
     *
     * @param {TonTransaction | Cell} tx - The transaction, or a signed transfer as a TON Cell.
     * @returns {Promise<Omit<TransactionResult, 'hash'>>} The transaction's quotes.
     */
    quoteSendTransaction(tx: TonTransaction | Cell): Promise<Omit<TransactionResult, "hash">>;
    /**
     * Sends a transaction.
     *
     * @param {TonTransaction | Cell} tx - The transaction, or a signed transfer as a TON Cell.
     * @returns {Promise<TransactionResult>} The transaction's result.
     * @throws {Error} If the transaction's cost exceeds the maximum transaction fee option.
     */
    sendTransaction(tx: TonTransaction | Cell): Promise<TransactionResult>;
    /**
     * Transfers a token to another address.
     *
     * @param {TransferOptions} options - The transfer's options.
     * @returns {Promise<TransferResult>} The transfer's result.
     * @throws {Error} If the transfer's cost exceeds the maximum transfer fee option.
     */
    transfer(options: TransferOptions): Promise<TransferResult>;
    /**
     * Returns a read-only copy of the account.
     *
     * @returns {Promise<WalletAccountReadOnlyTon>} The read-only account.
     */
    toReadOnlyAccount(): Promise<WalletAccountReadOnlyTon>;
    /**
     * Disposes the wallet account, erasing the private key from the memory.
     */
    dispose(): void;
    /**
     * Creates and returns a v5r1 transfer to execute the given message, signed with the account's key.
     *
     * @protected
     * @param {MessageRelaxed} message - The message.
     * @returns {Promise<Cell>} The signed v5r1 transfer.
     */
    protected _getTransfer(message: MessageRelaxed): Promise<Cell>;
}
export type MessageRelaxed = import("@ton/ton").MessageRelaxed;
export type TonTransactionReceipt = import("@ton/ton").Transaction;
export type Cell = import("@ton/core").Cell;
export type IWalletAccount<TSignedTransaction> = import("@tetherto/wdk-wallet").IWalletAccount<TSignedTransaction>;
export type KeyPair = import("@tetherto/wdk-wallet").KeyPair;
export type TransactionResult = import("@tetherto/wdk-wallet").TransactionResult;
export type TransferOptions = import("@tetherto/wdk-wallet").TransferOptions;
export type TransferResult = import("@tetherto/wdk-wallet").TransferResult;
export type TonTransaction = import("./wallet-account-read-only-ton.js").TonTransaction;
export type TonClientConfig = import("./wallet-account-read-only-ton.js").TonClientConfig;
export type TonWalletConfig = import("./wallet-account-read-only-ton.js").TonWalletConfig;
import WalletAccountReadOnlyTon from './wallet-account-read-only-ton.js';
