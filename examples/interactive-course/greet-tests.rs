#[cfg(test)]
mod checks {
    use super::greet;

    #[test]
    fn greets() {
        assert_eq!(greet(), "hello");
    }
}
