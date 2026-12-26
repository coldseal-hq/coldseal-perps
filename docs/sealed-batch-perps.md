# Sealed batch perpetuals

## The problem

On a public chain an order can be read before it trades, so others can move ahead of it.

## The flow

```
commit (hash + bond) ──► batch closes ──► reveal window ──► settle at one price
```

- A batch is 25 slots. An order may be sealed up to 8 batches ahead, so there is time to approve it in a wallet.
- Reveals are accepted for 200 slots after the batch closes.
- Settlement needs an oracle price published after the reveal window ends.
- Every order in a batch gets that price, so arrival order inside a batch does not matter.
- A limit order outside its limit, or one left unsettled for 600 slots after the window, is cancelled.

## Peer to pool

Traders trade against a shared vault. Margin is isolated per position, so a loss never exceeds that position's margin. When the vault cannot cover all profits, payments are scaled down (see [coldseal-percolator](https://github.com/coldseal-hq/coldseal-percolator)).

## What stays public

Revealed orders and open positions are readable. Sealing hides an order only until it is revealed.

## Trust

The keeper pushes prices and holds the test token mint authority. Settlement and liquidation can be called by anyone.
