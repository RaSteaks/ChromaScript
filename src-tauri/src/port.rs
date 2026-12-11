use std::net::{Ipv4Addr, TcpListener};

pub fn free(port: u16) -> bool {
    TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok()
}

// WKWebView preferences belong to an origin, including the port. Keep the saved
// origin even if an earlier port in the default range has since become free.
pub fn choose(preferred: Option<u16>, mut available: impl FnMut(u16) -> bool) -> Option<u16> {
    preferred
        .into_iter()
        .chain((8765..=8799).filter(|p| Some(*p) != preferred))
        .find(|p| available(*p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retains_origin_and_scans_only_the_documented_range() {
        assert_eq!(choose(Some(8878), |_| true), Some(8878));
        assert_eq!(choose(Some(8878), |p| p == 8767), Some(8767));
        assert_eq!(choose(None, |p| p == 8799), Some(8799));
        assert_eq!(choose(None, |_| false), None);
    }

    #[test]
    fn occupied_saved_port_is_probed_once_before_the_first_free_fallback() {
        let mut probed = Vec::new();
        let chosen = choose(Some(8767), |port| {
            probed.push(port);
            (8768..=8799).contains(&port)
        });
        assert_eq!(chosen, Some(8768));
        assert_eq!(probed, [8767, 8765, 8766, 8768]);
    }

    #[test]
    fn null_and_boundary_preferences_probe_only_the_required_candidates() {
        for (preference, first) in [(None, 8765), (Some(1024), 1024), (Some(u16::MAX), u16::MAX)] {
            let mut probed = Vec::new();
            assert_eq!(
                choose(preference, |port| {
                    probed.push(port);
                    true
                }),
                Some(first)
            );
            assert_eq!(probed, [first]);
        }
        let mut exhausted = Vec::new();
        assert_eq!(
            choose(None, |port| {
                exhausted.push(port);
                false
            }),
            None
        );
        assert_eq!(exhausted, (8765..=8799).collect::<Vec<_>>());
    }

    #[test]
    fn occupied_loopback_socket_is_unavailable() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        assert!(!free(listener.local_addr().unwrap().port()));
    }
}
