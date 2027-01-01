/**
 * Creates an http adapter that serves an account's history like the ton center v2 api: from the requested
 * transaction backwards or, if no logical time is given, from the latest one.
 */
export default function createTonCenterAdapter (transactions) {
  const history = transactions.map(transaction => ({
    data: transaction.raw.toBoc().toString('base64'),
    utime: transaction.now,
    transaction_id: { lt: transaction.lt.toString(), hash: transaction.hash().toString('base64') },
    fee: transaction.totalFees.coins.toString(),
    storage_fee: '0',
    other_fee: '0',
    out_msgs: []
  }))

  return async ({ data }) => {
    const { lt, limit } = JSON.parse(data).params
    const start = lt ? history.findIndex(({ transaction_id: id }) => id.lt === lt) : 0

    return { status: 200, data: { ok: true, result: history.slice(start, start + limit) } }
  }
}
