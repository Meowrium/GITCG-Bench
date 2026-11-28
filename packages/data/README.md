# `@gi-tcg/data` Standard Card Data for Genius Invokation

> **Warning**
>
> This is an ESM-only package.

## Usage

```js
import getData from "@gi-tcg/data";
import { Game } from "@gi-tcg/core";

// decks 必填：双方牌组，各为 { characters: number[]; cards: number[] }
const state = Game.createInitialState({
  decks: [deck0, deck1],
  data: getData(),
});
```

