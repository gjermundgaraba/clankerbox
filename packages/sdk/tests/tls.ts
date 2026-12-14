import { getCACertificates, setDefaultCACertificates } from "node:tls";

import { Redacted } from "effect";

export const testTls = {
  cert: `-----BEGIN CERTIFICATE-----
MIIBkDCCATagAwIBAgIUAefLIV/Ow56QD54V8ZjeBV9mTKkwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTEyMzIzMDgzOFoYDzIxMjYxMDMw
MjMwODM4WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAQehrGV6JVSa+njkNJdYF/7JHh9OTsAOr00F56KAODq96ryOPx6s9+8
4Z9jvCBNY0YkV09aa3ppZ47QYY1fHypYo2QwYjAdBgNVHQ4EFgQUNP+67C9AoUgW
ruf1HoHGR6H7AsowHwYDVR0jBBgwFoAUNP+67C9AoUgWruf1HoHGR6H7AsowDwYD
VR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMAoGCCqGSM49BAMCA0gAMEUC
IQDDt9bqpYQcJgmbjd4/RCjw+YbWEXsIKYkEsUpy9BOXDQIgEcVX/VB8NBO7XPZG
GHqrj0OTx5uDEe7E56dqrTrm+Mo=
-----END CERTIFICATE-----`,
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgxsickRilJzehnkO2
fiHSjWZ83MD/sknBHkveGvi5HtqhRANCAAQehrGV6JVSa+njkNJdYF/7JHh9OTsA
Or00F56KAODq96ryOPx6s9+84Z9jvCBNY0YkV09aa3ppZ47QYY1fHypY
-----END PRIVATE KEY-----`,
};

setDefaultCACertificates([...getCACertificates(), testTls.cert]);

export const callerToken = Redacted.make(`cbx_${"a".repeat(64)}`);
export const hostToken = Redacted.make(`cbxh_${"b".repeat(64)}`);
