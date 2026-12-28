---
title: Device Pairing Protocol
description: The wire protocol a native client uses to pair with a Maestro desktop and get its own revocable credential, with the exact OPAQUE profile and a test vector.
icon: key
---

This page is for people who write a client for Maestro, such as a phone app. It specifies `maestro-device-pairing/1`, the protocol [Maestro Lite](/remote-control#maestro-lite) uses to pair. A client that follows it gets a credential of its own. The user sees that device on the desktop and can revoke it without touching any other device.

To pair a second computer with Lite, you do not need this page. See [Remote Control](/remote-control).

## What pairing gives you

- **One credential for each device.** It is not the security token in the web interface URL.
- **Full operator access.** The only scope is `host.control`: chats, agents, terminals, and files.
- **No expiry.** The credential works until the user removes the device on the desktop. For a short time after pairing, the client can also [cancel](#cancel).
- **One host and one address.** The credential is valid only for the `instanceId` and the endpoint origin it was paired on. If a tunnel gets a new URL, pair again.

Store the credential in the platform's secure storage. The desktop keeps only a SHA-256 digest of it.

## Transport

Every operation is a `POST` with a JSON body to `/.well-known/maestro/pairing/<operation>`:

```json
{ "route": { "endpoint": "https://aster.example.test", "source": "cloudflare" }, "payload": {} }
```

- `endpoint` is the bare origin you connect to. The `Host` header must match it. A native client sends no `Origin` header.
- `source` is `lan`, `tailscale`, or `cloudflare`. For a plain `http:` endpoint it must be `lan` for a private IPv4 address and `tailscale` for a Tailscale address.
- Send the same `route` on every call.
- A request body can be at most 16384 bytes, and each string in `payload` at most 4096 characters.

A failure is a non-200 status with `{ "error": "<code>" }`. When Remote Desktop Access is off, the desktop redirects to `https://runmaestro.ai`. Do not follow redirects.

<Warning>
LAN endpoints use plain HTTP. OPAQUE keeps the code and the session key off the wire, but the credential itself is sent in a header on every later request. Use Tailscale or a Cloudflare Tunnel on a network you do not trust.
</Warning>

## Message order

| Step | Operation  | `payload`                                                                                 | Response                       |
| ---- | ---------- | ----------------------------------------------------------------------------------------- | ------------------------------ |
| 1    | `describe` | `{}`                                                                                      | The host descriptor            |
| 2    | `begin`    | `clientName`, `clientNonce`, `capabilityHash`, `scope`, `epoch`, `supportsIssuedAt: true` | The challenge                  |
| 3    | `status`   | `id`, `capability`                                                                        | `{ state, expiresAt }`         |
| 4    | `start`    | `id`, `capability`, `message` (KE1)                                                       | `{ attemptId, loginResponse }` |
| 5    | `finish`   | `id`, `capability`, `attemptId`, `message` (KE3)                                          | `{ "success": true }`          |
| 6    | `status`   | `id`, `capability`                                                                        | `{ state, expiresAt }`         |
| 7    | `claim`    | `id`, `capability`, `proof`                                                               | `{ grant, proof }`             |

1. **`describe`** returns `protocol`, `hostKey`, `epoch`, `instanceId`, and `scope`. Refuse any `protocol` or `scope` you do not know. The host makes a new `hostKey` and `epoch` each time it starts pairing, so do not pin them. Compare `instanceId` with the host the user selected.
2. **`begin`** opens a request. `clientNonce` and `capability` are each 32 random bytes in base64url. Send `capabilityHash`, the lowercase hex SHA-256 of the `capability` **text**, and keep `capability` secret until step 3. `clientName` is 1 to 64 characters with no control characters and no space at either end. The response repeats the descriptor and the route, and adds `requestId`, `hostNonce`, `issuedAt`, and `expiresAt`. Check that `clientNonce` and `clientName` are the values you sent, that `endpoint` and `source` match your `route`, and that `protocol`, `hostKey`, `epoch`, `instanceId`, and `scope` match `describe`. The host does not return `capabilityHash` or `supportsIssuedAt`. An `issuedAt` in the response shows that the host accepted `supportsIssuedAt`.
3. **Poll `status`** until `state` is `pin-issued`. The user has now chosen **Show code** on the desktop. `id` is the `requestId`.
4. **`start`** sends KE1 and returns KE2 as `loginResponse`.
5. **`finish`** sends KE3. If the client cannot open KE2, the code was wrong: send `reject` with `id`, `capability`, and `attemptId`, then ask for the code again.
6. **Poll `status`** until `state` is `approved`. The user has now chosen **Pair device and allow control**.
7. **`claim`** proves the session key and returns the grant. The host accepts it once.

The other states are `awaiting-host`, `awaiting-confirmation`, `paired`, `cancelled`, `expired`, and `locked`. The last three are final.

### Cancel

`cancel` with `id` and `capability` ends an open request. After `claim`, it also revokes the device, but only until `grant.expiresAt`, 8 hours after the user approved, and only while the host still has the request.

After that, `cancel` cannot remove the device. It can return success and leave the credential valid, or fail because the host restarted or stopped pairing and no longer knows the request. Do not tell the user that access is gone. Tell them to remove the device on the desktop, under **Paired devices** in **Manage access**. If the response to `claim` was lost, the device can still be in that list.

An error from `cancel` after `claim` can also mean that the desktop could not save the change. The desktop refuses the credential at once, but the device and its access can come back when the desktop restarts. Do not take a later success as proof: a second `cancel` does not save the change again. Tell the user to restart the desktop, look under **Paired devices**, and remove the device if it is there.

### Limits

| Limit                                       | Value      |
| ------------------------------------------- | ---------- |
| Life of the code, from `begin`              | 10 minutes |
| Time for the user to approve, from `finish` | 10 minutes |
| Time from `start` to `finish`               | 10 seconds |
| Code attempts for one request               | 5          |
| Code attempts for the host, each minute     | 12         |
| New requests for the host, each minute      | 8          |
| Open requests for the host                  | 4          |
| Calls to one operation, each minute         | 90         |

The 10 seconds from `start` to `finish` include Argon2id on the client. Measure it on your slowest device. Without `supportsIssuedAt: true`, the code lasts only 2 minutes and the challenge has no `issuedAt`.

The host clock and the client clock can differ. Use `expiresAt - issuedAt` as a duration from the moment you got the response.

## The OPAQUE profile

The login is OPAQUE-3DH from [RFC 9807](https://www.rfc-editor.org/rfc/rfc9807.html):

| Parameter       | Value                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------- |
| OPRF            | `ristretto255-SHA512`, base mode ([RFC 9497](https://www.rfc-editor.org/rfc/rfc9497.html))                  |
| Group           | `ristretto255`                                                                                              |
| KDF, MAC, Hash  | HKDF-SHA-512, HMAC-SHA-512, SHA-512                                                                         |
| KSF             | Argon2id version 0x13, memory 65536 KiB, 3 iterations, parallelism 4, 16 zero bytes of salt, 64-byte output |
| Context         | Empty                                                                                                       |
| Password        | The six-digit code as ASCII text, with its leading zeros                                                    |
| Client identity | See below                                                                                                   |
| Server identity | See below                                                                                                   |

The Argon2id parameters are **not** the ones RFC 9807 recommends. A library that uses the RFC defaults does not work with Maestro until you change them.

The client does only the login. The host does the registration itself when the user chooses **Show code**.

### Encoding

Every binary value is base64url with no padding ([RFC 4648, section 5](https://www.rfc-editor.org/rfc/rfc4648.html#section-5)). The messages are the plain RFC 9807 structures:

| Message | Bytes | Fields, in order                                                                                                                   |
| ------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------- |
| KE1     | 96    | `blinded_message` 32, `client_nonce` 32, `client_public_keyshare` 32                                                               |
| KE2     | 320   | `evaluated_message` 32, `masking_nonce` 32, `masked_response` 128, `server_nonce` 32, `server_public_keyshare` 32, `server_mac` 64 |
| KE3     | 64    | `client_mac` 64                                                                                                                    |

The OPAQUE `client_nonce` in KE1 is a new random value. It is not the `clientNonce` from `begin`.

### Identities

Both identities are JSON text, as UTF-8 bytes, built from the challenge:

```text
client = json([protocol, requestId, clientNonce, clientName])
server = json([protocol, hostNonce, hostKey, instanceId, epoch, endpoint, source, issuedAt, expiresAt, scope])
```

`json` is the output of JavaScript `JSON.stringify`, byte for byte. It has no spaces. It does not escape `/` or characters outside ASCII. Many JSON encoders escape `/` by default, and the login then fails.

### After KE2

After you open KE2, compare the server's static public key from the envelope with `hostKey` from the challenge. If they differ, send `reject` and stop. The 64-byte `session_key` is the key for every proof below. The `export_key` is not used.

## Proofs and the credential

```text
mac(body) = base64url(HMAC-SHA-256(session_key, json(body)))

binding    = json({"client": client, "server": server})
grantBody  = grant.id, grant.requestId, grant.hostKey, grant.scope, grant.issuedAt, grant.expiresAt, grant.binding

claimProof = mac(["claim", binding])
grantProof = mac(["grant", ...grantBody])
credential = grant.id + "." + mac(["device", ...grantBody])
```

`client` and `server` are the identity strings, so `binding` holds JSON text inside JSON text. The members are in the order shown.

1. Send `claimProof` as `proof` in `claim`.
2. Check that the `proof` in the response equals `grantProof`. Compare in constant time.
3. Check that `grant.requestId`, `grant.hostKey`, `grant.scope`, and `grant.binding` match your own values.
4. Compute `credential` and store it. The host never sends it.

`grant.expiresAt` limits the pairing request, not the credential.

## Use the credential

Send the credential in the `x-maestro-device-credential` header on every request below `/.well-known/maestro/connect/`, the WebSocket upgrade at `/.well-known/maestro/connect/ws` included.

| Result                                  | Meaning                                                | What to do            |
| --------------------------------------- | ------------------------------------------------------ | --------------------- |
| `403` with `device-pairing-required`    | The device was revoked, or the credential is not valid | Delete it, pair again |
| WebSocket close `4403`                  | The same, on an open socket                            | Delete it, pair again |
| `503` with `host-transport-unavailable` | The host is refreshing its private network state       | Try again later       |
| WebSocket close `1012`                  | The same, on an open socket                            | Connect again         |

When the user revokes a device, the desktop refuses its next request at once and closes its open sockets within about a second.

## Test vector

This is one full pairing. The first three OPAQUE inputs are the random values a client normally makes. Set them in your test, and every other value must match. All binary values are base64url. `oprfOutput`, `stretchedOutput`, and `randomizedPassword` are intermediate values from RFC 9807, to help you find the step that is wrong.

The Maestro test suite reads this block and checks it against the code.

```json pairing-vector
{
	"pin": "628079",
	"capability": "RhOEK99kkwciZCJppKlXQjyzPuO9Uw_ohRjHgvwAP3M",
	"capabilityHash": "7617610aadc27b23e088ee13ceea97e06b2df4f44ab33349b43be6ca21bd99c4",
	"challenge": {
		"protocol": "maestro-device-pairing/1",
		"hostKey": "ftcLEawOGwLxXurCRw26tFeTLjow5c5-WtYu8tPs2WA",
		"epoch": "FBSwFJc3UrgcOTXwgbVfgHlLaKi3FYNmK5BgPVSbSkY",
		"instanceId": "aster-id",
		"scope": "host.control",
		"endpoint": "https://aster.example.test",
		"source": "cloudflare",
		"requestId": "pPg6XsZQKVWeY0jpZKvTFK_0zFBarDSnU9nXjjGP8qM",
		"clientNonce": "D-f1YUpHo4po70kDT8CU278Z0yoGV0WFrhLxlb66NPk",
		"hostNonce": "cOqpE5mdbAMUmey8drL56IDavtdeRS2i6ONneOieXGs",
		"clientName": "Zoë \"1/2\"",
		"issuedAt": 1800000000000,
		"expiresAt": 1800000600000
	},
	"opaqueBlind": "AA_rpgkxRXAKyJWIT-8VJf82MSibx3RqTS6g0jtyFwY",
	"opaqueClientNonce": "hPGDnwMjtaL8h9z7l5YDeUsvBBR6GfnwE2Yiq8OvpR0",
	"opaqueClientSecretKeyshare": "KrtVJtDNDCrYY1OnmINdQ21D_aTjEAxfgjOUkwVNYwM",
	"clientIdentity": "[\"maestro-device-pairing/1\",\"pPg6XsZQKVWeY0jpZKvTFK_0zFBarDSnU9nXjjGP8qM\",\"D-f1YUpHo4po70kDT8CU278Z0yoGV0WFrhLxlb66NPk\",\"Zoë \\\"1/2\\\"\"]",
	"serverIdentity": "[\"maestro-device-pairing/1\",\"cOqpE5mdbAMUmey8drL56IDavtdeRS2i6ONneOieXGs\",\"ftcLEawOGwLxXurCRw26tFeTLjow5c5-WtYu8tPs2WA\",\"aster-id\",\"FBSwFJc3UrgcOTXwgbVfgHlLaKi3FYNmK5BgPVSbSkY\",\"https://aster.example.test\",\"cloudflare\",1800000000000,1800000600000,\"host.control\"]",
	"ke1": "MqRLywEJ6f0YHag9R09KrMwrMmwk5IgCP50EhXty4iiE8YOfAyO1ovyH3PuXlgN5Sy8EFHoZ-fATZiKrw6-lHVryKLulwAmbquJOtgPm6Gdl6AbuKSCu0X8MCBCj1Ns7",
	"ke2": "1GM4PLKw7WwthzrYPnAmSEMghfUjEWcEzFYbeGzxQiljbDb7jhrAYcYfK5M6cSPezjli9_3o2pYdDge5phPV0EM38YF7qzPr6sH-8lhQyyajtu_UdzF9cd4YIYlLBAK0-N0wDlPPRbHix5jBigtKIBSG0aIGMi6Krq2Qb7IYys4M9m04mJCDd32FMtA3Nn3ELnUnnxSQtKAeT1p8obAaKk7u9NQBHwlclsrzrYzBUmHn_fN9NbGs4aZ0CjNsqR6zHwL5CUIEKCj75GvLXk1W6G3rpxZHQcEsr4vcJA5MBOpymGxd0e1NnDRV86JMxdgbIe9xc6xokA1YSu9o-SWbPnQHj8re25fZPedvN412LNzfBjaRAmsJpV6uJG9I_9dcoUCSXmCzpZoTwS8RX5y8YCXjGnwA2Fs1JAOWkvbRnfE",
	"oprfOutput": "UWkPofI4P0HTdu_vRbp9JtfRJO6e6zlpjoUqPAUVzvY_eM2gX_3w0Kgq67a83SP-CMxtIl_MP6sf6STVRKnMPw",
	"stretchedOutput": "w5ylpgk_EPwe2_G7eYIpf0LS5Y6Saf4Deum_I-dInNOEW1GFBo0g2yv556JSUk1sbtr79z0aEIc19Zvbc9j3Zg",
	"randomizedPassword": "Gm-nkI2D6k3pLqIZhHZKlmHNoUk_TI4NAwXvK43_xvCS93m4ywk9gL9HjfvSBgYbNMbm_mfl-fycwTr-9eGoWw",
	"ke3": "F33FZHjA8FmumeGlrOuOQOzr1Blemu0DbM18NUwdSyuFW63aNTrfSg4mNEmWdmINE0hm93VfQbJ9yhJ2X1uzFA",
	"sessionKey": "B0RA4qNZzi78G7g9mjrtI3tgQNq29hlwI-XekiFc66rg31E4nDsys9K-KqrxUIF9h1rmfKKFWvT1B8T9o1FRzQ",
	"claimProof": "Tybql4bG8PJVKVqc8uIvdy0Qm2xCIAKhCFOUddYqWaE",
	"grant": {
		"id": "fC6h1hN7jW4J04YX-YJlVrHsalIwzIN7iJVQ34bJqhs",
		"requestId": "pPg6XsZQKVWeY0jpZKvTFK_0zFBarDSnU9nXjjGP8qM",
		"hostKey": "ftcLEawOGwLxXurCRw26tFeTLjow5c5-WtYu8tPs2WA",
		"scope": "host.control",
		"issuedAt": 1800000000000,
		"expiresAt": 1800028800000,
		"binding": "{\"client\":\"[\\\"maestro-device-pairing/1\\\",\\\"pPg6XsZQKVWeY0jpZKvTFK_0zFBarDSnU9nXjjGP8qM\\\",\\\"D-f1YUpHo4po70kDT8CU278Z0yoGV0WFrhLxlb66NPk\\\",\\\"Zoë \\\\\\\"1/2\\\\\\\"\\\"]\",\"server\":\"[\\\"maestro-device-pairing/1\\\",\\\"cOqpE5mdbAMUmey8drL56IDavtdeRS2i6ONneOieXGs\\\",\\\"ftcLEawOGwLxXurCRw26tFeTLjow5c5-WtYu8tPs2WA\\\",\\\"aster-id\\\",\\\"FBSwFJc3UrgcOTXwgbVfgHlLaKi3FYNmK5BgPVSbSkY\\\",\\\"https://aster.example.test\\\",\\\"cloudflare\\\",1800000000000,1800000600000,\\\"host.control\\\"]\"}"
	},
	"grantProof": "76uiGzBStcw0poOh55ACpDuZM5bUbQZTdtmgXvci9uQ",
	"credential": "fC6h1hN7jW4J04YX-YJlVrHsalIwzIN7iJVQ34bJqhs.YhD7RqpNBB0T5AYk0wg8dkHRzAgfD_HpnKM7r5tdHiY"
}
```
