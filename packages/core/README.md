# `@gi-tcg/core` Genius Invokation Simulator Core Library

> **Warning**
>
> This is an ESM-only package.

## Usage

```js
import { Game } from "@gi-tcg/core";
import getData from "@gi-tcg/data";

// decks 必填：双方牌组，各为 { characters: number[]; cards: number[] }
const state = Game.createInitialState({
  decks: [deck0, deck1],
  data: getData(),
});
const game = new Game(state);
```

More details see [development docs](../../docs/development/README.md) (Chinese only).
