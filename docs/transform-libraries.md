# Transform libraries

Transform scripts run inside a Node.js VM context with these libraries available:

- **Lodash** as `lodash` or `_` for collection, object, string, and utility functions.
- **Day.js** as `dayjs` for date parsing, formatting, and manipulation.

Example:

```js
const occurredOn = dayjs(payload.created_at).format('YYYY-MM-DD');
return {
  payload: {
    order_key: lodash.snakeCase(payload.order_name),
    occurred_on: occurredOn,
  },
};
```

Library code is evaluated from its installed distribution inside the VM for each transform context. The transform does not receive host-side library objects. The VM has a 50 ms execution timeout, but Node.js documents that `vm` is not a security boundary; use transform scripts only from trusted administrators.
