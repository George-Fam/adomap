//! TLS channel binding `tls-server-end-point` (RFC 5929, section 4) from the server's leaf
//! certificate, for Negotiate (IIS Extended Protection).
//!
//! The hash is SHA-256 when the certificate's signature uses MD5 or SHA-1, otherwise the
//! signature's own hash. The binding is undefined (`None`) for signatures without a single
//! hash (EdDSA, RSASSA-PSS) and for algorithms not listed here: with such a server certificate
//! no binding is sent, so IIS with Extended Protection set to Require refuses the sign-in.
//! The signature algorithm is read with a small DER walk of the certificate's outer structure
//! only.
use sha2::{Digest, Sha224, Sha256, Sha384, Sha512};

const PREFIX: &[u8] = b"tls-server-end-point:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Hash {
    Sha224,
    Sha256,
    Sha384,
    Sha512,
}

/// `tls-server-end-point:` followed by the certificate hash, or `None` when the binding is
/// undefined or the certificate cannot be read.
pub fn tls_server_end_point(cert_der: &[u8]) -> Option<Vec<u8>> {
    let hash = binding_hash(signature_algorithm(cert_der)?)?;
    let digest = match hash {
        Hash::Sha224 => Sha224::digest(cert_der).to_vec(),
        Hash::Sha256 => Sha256::digest(cert_der).to_vec(),
        Hash::Sha384 => Sha384::digest(cert_der).to_vec(),
        Hash::Sha512 => Sha512::digest(cert_der).to_vec(),
    };
    let mut out = PREFIX.to_vec();
    out.extend_from_slice(&digest);
    Some(out)
}

/// The hash for a signature algorithm OID (content bytes), per RFC 5929.
fn binding_hash(oid: &[u8]) -> Option<Hash> {
    const RSA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01]; // 1.2.840.113549.1.1
    const ECDSA: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04]; // 1.2.840.10045.4
    const DSA_SHA1: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x38, 0x04, 0x03]; // 1.2.840.10040.4.3
    const NIST_SIG: &[u8] = &[0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03]; // 2.16.840.1.101.3.4.3
    if let Some(rest) = oid.strip_prefix(RSA) {
        return match rest {
            [0x04] | [0x05] => Some(Hash::Sha256), // md5WithRSA, sha1WithRSA
            [0x0b] => Some(Hash::Sha256),
            [0x0c] => Some(Hash::Sha384),
            [0x0d] => Some(Hash::Sha512),
            [0x0e] => Some(Hash::Sha224),
            // 0x0a RSASSA-PSS: the hash sits in the parameters; the binding is undefined.
            _ => None,
        };
    }
    if let Some(rest) = oid.strip_prefix(ECDSA) {
        return match rest {
            [0x01] => Some(Hash::Sha256), // ecdsa-with-SHA1
            [0x03, 0x01] => Some(Hash::Sha224),
            [0x03, 0x02] => Some(Hash::Sha256),
            [0x03, 0x03] => Some(Hash::Sha384),
            [0x03, 0x04] => Some(Hash::Sha512),
            _ => None,
        };
    }
    if oid == DSA_SHA1 {
        return Some(Hash::Sha256);
    }
    if let Some(rest) = oid.strip_prefix(NIST_SIG) {
        return match rest {
            [0x01] => Some(Hash::Sha224), // dsa-with-sha224
            [0x02] => Some(Hash::Sha256), // dsa-with-sha256
            _ => None,
        };
    }
    // EdDSA (1.3.101.112/113) and anything else: undefined.
    None
}

/// The content bytes of `signatureAlgorithm.algorithm` in
/// `Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm, signatureValue }`.
fn signature_algorithm(der: &[u8]) -> Option<&[u8]> {
    const SEQUENCE: u8 = 0x30;
    const OID: u8 = 0x06;
    let (certificate, rest) = element(der, SEQUENCE)?;
    if !rest.is_empty() {
        return None;
    }
    let (_tbs, rest) = element(certificate, SEQUENCE)?;
    let (algorithm, _signature) = element(rest, SEQUENCE)?;
    let (oid, _parameters) = element(algorithm, OID)?;
    (!oid.is_empty()).then_some(oid)
}

/// One DER element with tag `tag` at the start of `input`: (content, what follows). Definite
/// lengths only, up to 4 length bytes, all within `input`.
fn element(input: &[u8], tag: u8) -> Option<(&[u8], &[u8])> {
    let (&first, rest) = input.split_first()?;
    if first != tag {
        return None;
    }
    let (&len_byte, rest) = rest.split_first()?;
    let (len, rest) = if len_byte < 0x80 {
        (len_byte as usize, rest)
    } else {
        let count = (len_byte & 0x7f) as usize;
        if count == 0 || count > 4 || rest.len() < count {
            return None;
        }
        let (bytes, rest) = rest.split_at(count);
        let len = bytes.iter().fold(0usize, |acc, &b| (acc << 8) | b as usize);
        (len, rest)
    };
    if len > rest.len() {
        return None;
    }
    Some(rest.split_at(len))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// DER element with `tag` and `content` (any length).
    fn der(tag: u8, content: &[u8]) -> Vec<u8> {
        let mut out = vec![tag];
        let len = content.len();
        if len < 0x80 {
            out.push(len as u8);
        } else {
            let bytes: Vec<u8> = len
                .to_be_bytes()
                .into_iter()
                .skip_while(|b| *b == 0)
                .collect();
            out.push(0x80 | bytes.len() as u8);
            out.extend(bytes);
        }
        out.extend_from_slice(content);
        out
    }

    /// A synthetic certificate skeleton: the outer structure with the given signature OID,
    /// a TBS of `tbs_len` filler bytes and a dummy signature. Not a valid certificate.
    fn skeleton(oid: &[u8], tbs_len: usize) -> Vec<u8> {
        let tbs = der(0x30, &vec![0x02; tbs_len]);
        let mut alg = der(0x06, oid);
        alg.extend(der(0x05, &[]));
        let alg = der(0x30, &alg);
        let sig = der(0x03, &[0x00, 0xaa, 0xbb]);
        der(0x30, &[tbs, alg, sig].concat())
    }

    fn expected(digest: Vec<u8>) -> Option<Vec<u8>> {
        Some([PREFIX.to_vec(), digest].concat())
    }

    const RSA: [u8; 8] = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01];

    #[test]
    fn hash_follows_the_signature_algorithm() {
        let oid = |last: u8| [RSA.as_slice(), &[last]].concat();
        // MD5 and SHA-1 move up to SHA-256; long-form lengths in the TBS.
        for last in [0x04, 0x05, 0x0b] {
            let cert = skeleton(&oid(last), 300);
            assert_eq!(
                tls_server_end_point(&cert),
                expected(Sha256::digest(&cert).to_vec()),
                "{last:#x}"
            );
        }
        let cert = skeleton(&oid(0x0c), 70_000);
        assert_eq!(
            tls_server_end_point(&cert),
            expected(Sha384::digest(&cert).to_vec())
        );
        let cert = skeleton(&oid(0x0d), 10);
        assert_eq!(
            tls_server_end_point(&cert),
            expected(Sha512::digest(&cert).to_vec())
        );
        let ecdsa_sha1 = skeleton(&[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x01], 10);
        assert_eq!(
            tls_server_end_point(&ecdsa_sha1).map(|b| b.len()),
            Some(PREFIX.len() + 32)
        );
        // RSASSA-PSS and Ed448: undefined.
        assert_eq!(tls_server_end_point(&skeleton(&oid(0x0a), 10)), None);
        assert_eq!(
            tls_server_end_point(&skeleton(&[0x2b, 0x65, 0x71], 10)),
            None
        );
    }

    #[test]
    fn generated_certificates() {
        use rcgen::{CertificateParams, KeyPair};
        let cert = |alg: &'static rcgen::SignatureAlgorithm| {
            let key = KeyPair::generate_for(alg).unwrap();
            let params = CertificateParams::new(vec!["tfs.example.com".to_string()]).unwrap();
            params.self_signed(&key).unwrap().der().to_vec()
        };
        let p256 = cert(&rcgen::PKCS_ECDSA_P256_SHA256);
        assert_eq!(
            tls_server_end_point(&p256),
            expected(Sha256::digest(&p256).to_vec())
        );
        let p384 = cert(&rcgen::PKCS_ECDSA_P384_SHA384);
        assert_eq!(
            tls_server_end_point(&p384),
            expected(Sha384::digest(&p384).to_vec())
        );
        assert_eq!(tls_server_end_point(&cert(&rcgen::PKCS_ED25519)), None);
    }

    #[test]
    fn malformed_input_gives_no_binding() {
        let good = skeleton(&[RSA.as_slice(), &[0x0b]].concat(), 10);
        assert!(tls_server_end_point(&good).is_some());
        // Every truncation fails cleanly.
        for len in 0..good.len() {
            assert_eq!(tls_server_end_point(&good[..len]), None, "{len}");
        }
        // Trailing data, wrong outer tag, indefinite and oversized lengths.
        assert_eq!(
            tls_server_end_point(&[good.clone(), vec![0]].concat()),
            None
        );
        let mut wrong = good.clone();
        wrong[0] = 0x31;
        assert_eq!(tls_server_end_point(&wrong), None);
        assert_eq!(tls_server_end_point(&[0x30, 0x80, 0x00, 0x00]), None);
        assert_eq!(
            tls_server_end_point(&[0x30, 0x85, 0xff, 0xff, 0xff, 0xff, 0xff]),
            None
        );
        // Empty OID.
        assert_eq!(tls_server_end_point(&skeleton(&[], 10)), None);
    }
}
