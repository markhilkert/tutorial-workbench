use crate::row::Row;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Token {
    Word(String),
    Number(u32),
    Text(String),
    Symbol(char),
    Ge,
    Le,
}

pub fn lex(sql: &str) -> Result<Vec<Token>, String> {
    let mut chars = sql.chars().peekable();
    let mut tokens = Vec::new();
    while let Some(c) = chars.next() {
        match c {
            c if c.is_whitespace() => {}
            '\'' => {
                let mut text = String::new();
                loop {
                    match chars.next() {
                        Some('\'') if chars.peek() == Some(&'\'') => {
                            chars.next();
                            text.push('\'');
                        }
                        Some('\'') => break,
                        Some(c) => text.push(c),
                        None => return Err("unterminated SQL string".into()),
                    }
                }
                tokens.push(Token::Text(text));
            }
            c if c.is_ascii_digit() => {
                let mut number = c.to_string();
                while chars.peek().is_some_and(|c| c.is_ascii_digit()) {
                    number.push(chars.next().unwrap());
                }
                tokens.push(Token::Number(
                    number.parse().map_err(|_| "id must fit u32")?,
                ));
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                let mut word = c.to_string();
                while chars
                    .peek()
                    .is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_')
                {
                    word.push(chars.next().unwrap());
                }
                tokens.push(Token::Word(word.to_ascii_uppercase()));
            }
            '>' | '<' if chars.peek() == Some(&'=') => {
                chars.next();
                tokens.push(if c == '>' { Token::Ge } else { Token::Le });
            }
            '(' | ')' | ',' | ';' | '*' | '=' | '<' | '>' => tokens.push(Token::Symbol(c)),
            _ => return Err(format!("unexpected character {c:?}")),
        }
    }
    Ok(tokens)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    Eq,
    Gt,
    Ge,
    Lt,
    Le,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Predicate {
    All,
    Compare(Op, u32),
}

impl Predicate {
    pub fn matches(self, id: u32) -> bool {
        match self {
            Self::All => true,
            Self::Compare(op, value) => match op {
                Op::Eq => id == value,
                Op::Gt => id > value,
                Op::Ge => id >= value,
                Op::Lt => id < value,
                Op::Le => id <= value,
            },
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Statement {
    Insert(Row),
    Select { predicate: Predicate, explain: bool },
    Update { id: u32, name: String },
    Delete(u32),
    CreateIndex,
    Begin,
    Commit,
    Rollback,
    Vacuum,
}

struct Parser {
    tokens: Vec<Token>,
    pos: usize,
}

impl Parser {
    fn next(&mut self) -> Result<Token, String> {
        let token = self
            .tokens
            .get(self.pos)
            .cloned()
            .ok_or("unexpected end of SQL")?;
        self.pos += 1;
        Ok(token)
    }

    fn word(&mut self, expected: &str) -> Result<(), String> {
        if self.next()? == Token::Word(expected.into()) {
            Ok(())
        } else {
            Err(format!("expected {expected}"))
        }
    }

    fn symbol(&mut self, expected: char) -> Result<(), String> {
        if self.next()? == Token::Symbol(expected) {
            Ok(())
        } else {
            Err(format!("expected {expected}"))
        }
    }

    fn number(&mut self) -> Result<u32, String> {
        if let Token::Number(n) = self.next()? {
            Ok(n)
        } else {
            Err("expected a u32 id".into())
        }
    }

    fn text(&mut self) -> Result<String, String> {
        if let Token::Text(s) = self.next()? {
            Ok(s)
        } else {
            Err("expected a single-quoted name".into())
        }
    }

    fn id_equals(&mut self) -> Result<u32, String> {
        self.word("WHERE")?;
        self.word("ID")?;
        self.symbol('=')?;
        self.number()
    }

    fn select(&mut self, explain: bool) -> Result<Statement, String> {
        self.symbol('*')?;
        self.word("FROM")?;
        self.word("USERS")?;
        let predicate = if self.tokens.get(self.pos) == Some(&Token::Word("WHERE".into())) {
            self.pos += 1;
            self.word("ID")?;
            let op = match self.next()? {
                Token::Symbol('=') => Op::Eq,
                Token::Symbol('>') => Op::Gt,
                Token::Symbol('<') => Op::Lt,
                Token::Ge => Op::Ge,
                Token::Le => Op::Le,
                _ => return Err("expected =, >, >=, <, or <=".into()),
            };
            Predicate::Compare(op, self.number()?)
        } else {
            Predicate::All
        };
        Ok(Statement::Select { predicate, explain })
    }
}

pub fn parse(sql: &str) -> Result<Statement, String> {
    let mut p = Parser {
        tokens: lex(sql)?,
        pos: 0,
    };
    let statement = match p.next()? {
        Token::Word(word) => match word.as_str() {
            "INSERT" => {
                p.word("INTO")?;
                p.word("USERS")?;
                p.word("VALUES")?;
                p.symbol('(')?;
                let id = p.number()?;
                p.symbol(',')?;
                let name = p.text()?;
                p.symbol(')')?;
                Statement::Insert(Row { id, name })
            }
            "SELECT" => p.select(false)?,
            "EXPLAIN" => {
                p.word("SELECT")?;
                p.select(true)?
            }
            "UPDATE" => {
                p.word("USERS")?;
                p.word("SET")?;
                p.word("NAME")?;
                p.symbol('=')?;
                let name = p.text()?;
                Statement::Update {
                    id: p.id_equals()?,
                    name,
                }
            }
            "DELETE" => {
                p.word("FROM")?;
                p.word("USERS")?;
                Statement::Delete(p.id_equals()?)
            }
            "CREATE" => {
                p.word("INDEX")?;
                if !matches!(p.next()?, Token::Word(_)) {
                    return Err("expected index name".into());
                }
                p.word("ON")?;
                p.word("USERS")?;
                p.symbol('(')?;
                p.word("ID")?;
                p.symbol(')')?;
                Statement::CreateIndex
            }
            "BEGIN" => Statement::Begin,
            "COMMIT" => Statement::Commit,
            "ROLLBACK" => Statement::Rollback,
            "VACUUM" => Statement::Vacuum,
            _ => return Err(format!("unsupported statement: {word}")),
        },
        _ => return Err("expected SQL keyword".into()),
    };
    if p.tokens.get(p.pos) == Some(&Token::Symbol(';')) {
        p.pos += 1;
    }
    if p.pos != p.tokens.len() {
        return Err("unexpected trailing SQL; run one statement at a time".into());
    }
    Ok(statement)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn handles_quotes_case_and_semicolons_in_strings() {
        assert_eq!(
            parse("insert INTO users values (9, 'O''Brien; Jr') ;").unwrap(),
            Statement::Insert(Row {
                id: 9,
                name: "O'Brien; Jr".into()
            })
        );
        assert!(parse("SELECT * FROM users; DELETE FROM users WHERE id = 9").is_err());
        assert!(parse("INSERT INTO users VALUES (4294967296, 'x')").is_err());
        assert!(parse("INSERT INTO users VALUES (1, 'unfinished)").is_err());
        assert!(parse("SELECT * FROM secrets").is_err());
    }
}
