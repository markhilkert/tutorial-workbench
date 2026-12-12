#[cfg(test)]
mod checks {
    use super::sum_even;

    #[test]
    fn zero() { assert_eq!(sum_even(0), 0); }
    #[test]
    fn six() { assert_eq!(sum_even(6), 12); }
}
