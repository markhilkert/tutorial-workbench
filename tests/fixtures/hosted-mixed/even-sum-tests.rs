#[cfg(test)]
mod checks {
    use super::sum_even;

    #[test]
    fn zero() { assert_eq!(sum_even(0), 0); }
    #[test]
    fn one() { assert_eq!(sum_even(1), 0); }
    #[test]
    fn six() { assert_eq!(sum_even(6), 12); }
    #[test]
    fn seven() { assert_eq!(sum_even(7), 12); }
    #[test]
    fn thousand() { assert_eq!(sum_even(1000), 250500); }
}
